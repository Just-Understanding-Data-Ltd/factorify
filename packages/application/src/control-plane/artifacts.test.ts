import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { makeRunArtifacts, makeRunEnrichments, type RunArtifact } from "@tx-agent-kit/factory-runs";
import { locateRunArtifact, parseByteRange } from "./artifacts";
import { runMigrations } from "./db/migrations";
import { openSqliteDb } from "./db/sqlite";
import type { ControlPlaneError } from "./schemas";

const tempDirs: Array<string> = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const r2Config = { accountId: "acct", bucket: "media", accessKeyId: "id", secretAccessKey: "secret" };

const setup = async (withR2 = false) => {
  const db = await Effect.runPromise(openSqliteDb(":memory:"));
  await Effect.runPromise(runMigrations(db));
  const root = mkdtempSync(join(tmpdir(), "factorify-artifacts-"));
  tempDirs.push(root);
  const artifactsRoot = join(root, "artifacts");
  mkdirSync(join(artifactsRoot, "run1"), { recursive: true });
  const deps = {
    runArtifacts: makeRunArtifacts(db.orm),
    enrichmentRepo: makeRunEnrichments(db.orm),
    artifactsRoot,
    ...(withR2 ? { r2Config } : {}),
  };
  const addArtifact = (row: Partial<Omit<RunArtifact, "id" | "created_at">> & { readonly filename: string; readonly uri: string }) =>
    Effect.runPromise(
      deps.runArtifacts.record({
        runId: row.run_id ?? "run1",
        filename: row.filename,
        mimeType: row.mime_type ?? "video/mp4",
        backend: row.backend ?? "local",
        storageKey: row.storage_key ?? row.uri,
        uri: row.uri,
        sha256: row.sha256 ?? "sha",
        bytes: row.bytes ?? 1,
        retentionClass: row.retention_class ?? "final",
      }),
    );
  const probe = (filenames: ReadonlyArray<string>) =>
    Effect.runPromise(
      deps.enrichmentRepo.upsertForRun({
        runId: "run1",
        factoryId: "example-editorial",
        input: { enricherId: "core-media-probe", itemsJson: JSON.stringify(filenames.map((filename) => ({ filename }))) },
      }),
    );
  return { deps, root, artifactsRoot, addArtifact, probe, close: () => db.raw.close() };
};

const failureCode = async <A>(effect: Effect.Effect<A, ControlPlaneError>): Promise<string> => {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) return "succeeded";
  const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail");
  return failure?._tag === "Fail" ? failure.error.code : "defect";
};

describe("locateRunArtifact", () => {
  it("serves a recorded local file inside the artifacts root", async () => {
    const { deps, artifactsRoot, addArtifact, close } = await setup();
    const path = join(artifactsRoot, "run1", "final.mp4");
    writeFileSync(path, "0123456789");
    await addArtifact({ filename: "final.mp4", uri: `file://${path}` });
    const located = await Effect.runPromise(locateRunArtifact(deps, "run1", "final.mp4"));
    expect(located.source).toMatchObject({ kind: "local", size: 10 });
    close();
  });

  it("refuses traversal in either segment and a local file outside the artifacts root", async () => {
    const { deps, root, addArtifact, close } = await setup();
    expect(await failureCode(locateRunArtifact(deps, "..", "final.mp4"))).toBe("bad_request");
    expect(await failureCode(locateRunArtifact(deps, "run1", "a\\b.mp4"))).toBe("bad_request");
    const outside = join(root, "secret.txt");
    writeFileSync(outside, "secret");
    await addArtifact({ filename: "leak.mp4", uri: `file://${outside}` });
    expect(await failureCode(locateRunArtifact(deps, "run1", "leak.mp4"))).toBe("unauthorized");
    await addArtifact({ filename: "gone.mp4", uri: `file://${join(root, "artifacts", "run1", "gone.mp4")}` });
    expect(await failureCode(locateRunArtifact(deps, "run1", "gone.mp4"))).toBe("not_found");
    expect(await failureCode(locateRunArtifact(deps, "run1", "never.mp4"))).toBe("not_found");
    close();
  });

  it("serves a sibling output only when core-media-probe recorded its filename", async () => {
    const { deps, artifactsRoot, addArtifact, probe, close } = await setup();
    const primary = join(artifactsRoot, "run1", "final.mp4");
    writeFileSync(primary, "video");
    writeFileSync(join(artifactsRoot, "run1", "thumb.png"), "png");
    writeFileSync(join(artifactsRoot, "run1", "other.png"), "png");
    await addArtifact({ filename: "final.mp4", uri: `file://${primary}` });
    await probe(["thumb.png"]);

    const sibling = await Effect.runPromise(locateRunArtifact(deps, "run1", "thumb.png"));
    expect(sibling.artifact.mime_type).toBe("image/png");
    expect(sibling.source).toMatchObject({ kind: "local", size: 3 });
    expect(await failureCode(locateRunArtifact(deps, "run1", "other.png"))).toBe("not_found");
    close();
  });

  it("keys an R2 sibling under the primary's prefix and returns an unservable record as is", async () => {
    const { deps, addArtifact, probe, close } = await setup(true);
    await addArtifact({ filename: "final.mp4", backend: "cloudflare-r2", storage_key: "runs/run1/v2/final.mp4", uri: "r2://media/runs/run1/v2/final.mp4" });
    await probe(["clip.webm"]);
    const sibling = await Effect.runPromise(locateRunArtifact(deps, "run1", "clip.webm"));
    expect(sibling.source).toEqual({ kind: "r2", cfg: r2Config, key: "runs/run1/v2/clip.webm" });
    expect(sibling.artifact.mime_type).toBe("video/webm");

    await addArtifact({ filename: "notes.md", backend: "external", uri: "https://example.com/notes.md" });
    expect((await Effect.runPromise(locateRunArtifact(deps, "run1", "notes.md"))).source).toEqual({ kind: "record" });
    close();
  });
});

describe("parseByteRange", () => {
  it("reads bytes=start-end, clamps the end and spots an unsatisfiable start", () => {
    expect(parseByteRange(undefined, 10)).toEqual({ kind: "whole" });
    expect(parseByteRange("bytes=2-6", 10)).toEqual({ kind: "partial", start: 2, end: 6 });
    expect(parseByteRange("bytes=4-", 10)).toEqual({ kind: "partial", start: 4, end: 9 });
    expect(parseByteRange("bytes=4-400", 10)).toEqual({ kind: "partial", start: 4, end: 9 });
    expect(parseByteRange("bytes=10-12", 10)).toEqual({ kind: "unsatisfiable" });
    expect(parseByteRange("bytes=6-2", 10)).toEqual({ kind: "unsatisfiable" });
    expect(parseByteRange("items=0-1", 10)).toEqual({ kind: "whole" });
  });
});
