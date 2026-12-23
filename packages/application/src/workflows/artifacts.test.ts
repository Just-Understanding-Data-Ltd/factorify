import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { makeRunArtifacts, makeRunEnrichments, makeRunHierarchy, openAttempt, type RunArtifact, sha256Hex } from "@domains/factory-runs";
import { failureOf, fakeR2Config, run, tempDir } from "@factorify/testing/testing";
import { locatePublishedPath, locateRunArtifact, parseByteRange, storeRunText } from "./artifacts";
import { failureCode, openTestDb } from "../platform/testing";

const setup = async (withR2 = false, bucket = "media") => {
  const db = await run(openTestDb());
  const root = tempDir();
  const artifactsRoot = join(root, "artifacts");
  mkdirSync(join(artifactsRoot, "run1"), { recursive: true });
  const deps = {
    runArtifacts: makeRunArtifacts(db.orm),
    runEnrichments: makeRunEnrichments(db.orm),
    runHierarchy: makeRunHierarchy(db.orm),
    artifactsRoot,
    ...(withR2 ? { r2Config: { ...fakeR2Config, bucket } } : {}),
  };
  const addArtifact = (row: Partial<Omit<RunArtifact, "id" | "created_at">> & { readonly filename: string; readonly uri: string }) =>
    run(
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
  const startAttempt = (attempt: number, at = new Date().toISOString()) =>
    openAttempt(db.orm, { runId: "run1", attempt, workerId: "w1", stageId: "slides", at });
  const probe = (filenames: ReadonlyArray<string>, artifactSha256?: string) =>
    run(
      deps.runEnrichments.upsertForRun({
        runId: "run1",
        factoryId: "example-editorial",
        input: { enricherId: "core-media-probe", artifactSha256, itemsJson: JSON.stringify(filenames.map((filename) => ({ filename }))) },
      }),
    );
  return { deps, root, artifactsRoot, addArtifact, probe, startAttempt };
};

describe("locateRunArtifact", () => {
  it("serves a recorded local file inside the artifacts root", async () => {
    const { deps, artifactsRoot, addArtifact } = await setup();
    const path = join(artifactsRoot, "run1", "final.mp4");
    writeFileSync(path, "0123456789");
    await addArtifact({ filename: "final.mp4", uri: `file://${path}` });
    const located = await run(locateRunArtifact(deps, "run1", "final.mp4"));
    expect(located.source).toMatchObject({ kind: "local", size: 10 });
  });

  it("refuses traversal in either segment and a local file outside the artifacts root", async () => {
    const { deps, root, addArtifact } = await setup();
    expect(await run(failureCode(locateRunArtifact(deps, "..", "final.mp4")))).toBe("bad_request");
    expect(await run(failureCode(locateRunArtifact(deps, "run1", "a\\b.mp4")))).toBe("bad_request");
    const outside = join(root, "secret.txt");
    writeFileSync(outside, "secret");
    await addArtifact({ filename: "leak.mp4", uri: `file://${outside}` });
    expect(await run(failureCode(locateRunArtifact(deps, "run1", "leak.mp4")))).toBe("unauthorized");
    // A folder whose name only starts like the root's is outside it.
    const beside = join(root, "artifacts-private");
    mkdirSync(beside);
    writeFileSync(join(beside, "clip.mp4"), "secret");
    await addArtifact({ filename: "beside.mp4", uri: `file://${join(beside, "clip.mp4")}` });
    expect(await run(failureCode(locateRunArtifact(deps, "run1", "beside.mp4")))).toBe("unauthorized");
    await addArtifact({ filename: "gone.mp4", uri: `file://${join(root, "artifacts", "run1", "gone.mp4")}` });
    expect(await run(failureCode(locateRunArtifact(deps, "run1", "gone.mp4")))).toBe("not_found");
    expect(await run(failureCode(locateRunArtifact(deps, "run1", "never.mp4")))).toBe("not_found");
  });

  // @spec INV-DUR-044
  it("finds a file by its place under its own artifacts root when the address names the folder of another machine", async () => {
    const { deps, root, artifactsRoot, addArtifact } = await setup();
    const there = join(root, "other-machine", "run1", "attempt-1");
    const address = `file://${join(there, "film.mp4")}`;
    await addArtifact({ filename: "film.mp4", uri: address });
    mkdirSync(join(artifactsRoot, "run1", "attempt-1"));
    writeFileSync(join(artifactsRoot, "run1", "attempt-1", "film.mp4"), "0123456789");
    expect((await run(locateRunArtifact(deps, "run1", "film.mp4"))).source).toMatchObject({ kind: "local", size: 10 });
    // Also when the other folder can be reached from here.
    mkdirSync(there, { recursive: true });
    writeFileSync(join(there, "film.mp4"), "other");
    expect((await run(locatePublishedPath(deps, join(there, "film.mp4"))))).toMatchObject({ kind: "local", size: 10 });
  });

  it("serves a file that no step returned only when core-media-probe recorded its name", async () => {
    const { deps, artifactsRoot, probe, startAttempt } = await setup();
    const folder = join(artifactsRoot, "run1", "attempt-1");
    mkdirSync(folder);
    for (const name of ["thumb.png", "other.png"]) writeFileSync(join(folder, name), "png");
    startAttempt(1, new Date(Date.now() - 1000).toISOString());
    await probe(["thumb.png"]);
    expect(await run(locateRunArtifact(deps, "run1", "thumb.png"))).toMatchObject({ mimeType: "image/png", source: { kind: "local", size: 3 } });
    expect(await run(failureCode(locateRunArtifact(deps, "run1", "other.png")))).toBe("not_found");
  });

  // @spec INV-WF-043
  it("serves every file of a run that was measured, not only the last one", async () => {
    const { deps, artifactsRoot, probe, startAttempt } = await setup();
    const folder = join(artifactsRoot, "run1", "attempt-1");
    mkdirSync(folder);
    startAttempt(1, new Date(Date.now() - 1000).toISOString());
    for (const name of ["slide-1.png", "slide-2.png"]) {
      writeFileSync(join(folder, name), name);
      await probe([name], name);
    }
    for (const name of ["slide-1.png", "slide-2.png"]) {
      expect((await run(locateRunArtifact(deps, "run1", name))).source).toMatchObject({ kind: "local", size: 11 });
    }
  });

  // @spec INV-WF-043
  it.each(["take.mov", "voice.flac", `${"a".repeat(150)}-0123456789ab.png`])("serves %s, which was measured and not recorded", async (name) => {
    const { deps, artifactsRoot, probe, startAttempt } = await setup();
    const folder = join(artifactsRoot, "run1", "attempt-1");
    mkdirSync(folder);
    writeFileSync(join(folder, name), "media");
    startAttempt(1, new Date(Date.now() - 1000).toISOString());
    await probe([name]);
    expect((await run(locateRunArtifact(deps, "run1", name))).source).toMatchObject({ kind: "local", size: 5 });
  });

  // @spec INV-WF-043
  it.each([false, true])("looks for a file where its own attempt stored it, once a later attempt has stored others (R2: %s)", async (withR2) => {
    const { deps, artifactsRoot, addArtifact, probe, startAttempt } = await setup(withR2);
    const started = Date.now();
    startAttempt(1, new Date(started - 60_000).toISOString());
    await probe(["slide.png"]);
    startAttempt(2, new Date(started + 60_000).toISOString());
    mkdirSync(join(artifactsRoot, "run1", "attempt-1"));
    if (!withR2) writeFileSync(join(artifactsRoot, "run1", "attempt-1", "slide.png"), "png");
    await addArtifact(
      withR2
        ? { filename: "post.md", backend: "cloudflare-r2", storage_key: "runs/run1/attempt-2/post.md", uri: "r2://media/runs/run1/attempt-2/post.md" }
        : { filename: "post.md", uri: `file://${join(artifactsRoot, "run1", "attempt-2", "post.md")}` },
    );
    expect((await run(locateRunArtifact(deps, "run1", "slide.png"))).source).toMatchObject(
      withR2 ? { kind: "r2", key: "runs/run1/attempt-1/slide.png" } : { kind: "local", size: 3 },
    );
  });

  it("returns a record it cannot serve as it is", async () => {
    const { deps, addArtifact } = await setup(true);
    const artifact = await addArtifact({ filename: "notes.md", backend: "external", uri: "https://example.com/notes.md" });
    expect((await run(locateRunArtifact(deps, "run1", "notes.md"))).source).toEqual({ kind: "record", artifact });
  });
});

describe("a file in R2 that this control plane cannot reach", () => {
  const uri = "r2://media/runs/run1/attempt-1/post.md";
  // @spec INV-WF-052
  it.each([
    ["has no R2 settings", false, "media"],
    ["uses another bucket, films", true, "films"],
  ])("says where the file is when the control plane %s", async (why, withR2, bucket) => {
    const { deps, artifactsRoot, addArtifact } = await setup(withR2, bucket);
    await addArtifact({ filename: "post.md", backend: "cloudflare-r2", storage_key: "runs/run1/attempt-1/post.md", uri });
    const unreachable = { code: "external_error", message: `The file is in R2 at ${uri}, and this control plane ${why}` };
    expect(await failureOf(locateRunArtifact(deps, "run1", "post.md"))).toMatchObject(unreachable);
    // The address that the run's journal kept.
    expect(await failureOf(locatePublishedPath(deps, join(artifactsRoot, "run1", "attempt-1", "post.md")))).toMatchObject(unreachable);
  });

  // @spec INV-DUR-044
  it.each([false, true])("is served from the folder when it was brought along from another's bucket (R2 of its own: %s)", async (withR2) => {
    const { deps, artifactsRoot, addArtifact } = await setup(withR2, "films");
    await addArtifact({ filename: "post.md", backend: "cloudflare-r2", storage_key: "runs/run1/attempt-1/post.md", uri });
    mkdirSync(join(artifactsRoot, "run1", "attempt-1"));
    writeFileSync(join(artifactsRoot, "run1", "attempt-1", "post.md"), "# Tea");
    expect((await run(locateRunArtifact(deps, "run1", "post.md"))).source).toMatchObject({ kind: "local", size: 5 });
  });

  it("names R2 when a published file is not on the disk and no record says where it is", async () => {
    const { deps, artifactsRoot } = await setup();
    const error = await failureOf(locatePublishedPath(deps, join(artifactsRoot, "run1", "attempt-1", "post.md")));
    expect(error.code).toBe("not_found");
    expect(error.message).toContain("no R2 settings");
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

describe("storeRunText", () => {
  const text = { runId: "run1", attempt: 1, name: "article", text: "# Rivers", outputType: "text/markdown" };

  it("keeps the text in the attempt's folder", async () => {
    const { deps, artifactsRoot } = await setup();
    const path = join(artifactsRoot, "run1", "attempt-1", "article.md");
    expect(await run(storeRunText(deps, text))).toEqual({ uri: `file://${path}`, sha256: sha256Hex("# Rivers"), mimeType: "text/markdown", bytes: 8 });
    expect(readFileSync(path, "utf8")).toBe("# Rivers");
  });

  it("refuses a run folder that links out of the artifacts root", async () => {
    const { deps, root, artifactsRoot } = await setup();
    const outside = join(root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(artifactsRoot, "run2"));
    expect((await failureOf(storeRunText(deps, { ...text, runId: "run2" }))).code).toBe("bad_request");
    expect(existsSync(join(outside, "attempt-1", "article.md"))).toBe(false);
  });
});
