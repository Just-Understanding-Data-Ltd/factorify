import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { openTestDb } from "@factorify/testing/testing";
import {
  currentAddress,
  listRunAttachmentArtifacts,
  makeRunArtifacts,
  MAX_RUN_ATTACHMENTS,
  recordArtifact,
  recordStepOutput,
  resolveRunAttachments,
  type RunArtifactInput,
  withOwnAttachments,
} from "./run-artifacts";
import { artifacts } from "./schema";

const setup = () => {
  const { db } = openTestDb(artifacts);
  return { db, runArtifacts: makeRunArtifacts(db) };
};

const input = (overrides: Partial<RunArtifactInput> = {}): RunArtifactInput => ({
  runId: "run_a",
  filename: "final.mp4",
  mimeType: "video/mp4",
  backend: "local-fs",
  storageKey: "final.mp4",
  uri: "file:///artifacts/run_a/final.mp4",
  sha256: "sha",
  bytes: 1,
  retentionClass: "final",
  ...overrides,
});

describe("run artifacts", () => {
  it.effect("finds the run's newest artifact with a filename, and nothing for another run or name", () => Effect.gen(function* () {
    const { db, runArtifacts } = setup();
    recordArtifact(db, input({ id: "art_old" }), "2026-01-01T00:00:00.000Z");
    recordArtifact(db, input({ id: "art_new" }), "2026-01-03T00:00:00.000Z");
    recordArtifact(db, input({ id: "art_mid" }), "2026-01-02T00:00:00.000Z");
    recordArtifact(db, input({ id: "art_other_run", runId: "run_b" }), "2026-01-09T00:00:00.000Z");

    expect((yield* runArtifacts.latestByFilename("run_a", "final.mp4"))?.id).toBe("art_new");
    expect(yield* runArtifacts.latestByFilename("run_a", "other.mp4")).toBeUndefined();
    expect(yield* runArtifacts.latestByFilename("run_c", "final.mp4")).toBeUndefined();
  }));

  it.effect("lists a run's artifacts newest first", () => Effect.gen(function* () {
    const { db, runArtifacts } = setup();
    recordArtifact(db, input({ id: "art_1" }), "2026-01-01T00:00:00.000Z");
    recordArtifact(db, input({ id: "art_3", filename: "b.png" }), "2026-01-03T00:00:00.000Z");
    recordArtifact(db, input({ id: "art_2", filename: "a.png" }), "2026-01-02T00:00:00.000Z");
    recordArtifact(db, input({ id: "art_x", runId: "run_b" }), "2026-01-04T00:00:00.000Z");

    expect((yield* runArtifacts.listForRun("run_a")).map((a) => a.id)).toEqual(["art_3", "art_2", "art_1"]);
  }));

  it.effect("records an artifact now, with a generated id unless one is given, and a duplicate id is a conflict", () => Effect.gen(function* () {
    const { runArtifacts } = setup();
    const generated = yield* runArtifacts.record(input());
    expect(generated.id).toMatch(/^art_/);
    expect(generated).toMatchObject({ run_id: "run_a", storage_key: "final.mp4", retention_class: "final", bytes: 1 });
    expect(Date.parse(generated.created_at)).not.toBeNaN();

    yield* runArtifacts.record(input({ id: "art_fixed", retentionClass: "attachment" }));
    const error = yield* Effect.flip(runArtifacts.record(input({ id: "art_fixed" })));
    expect(error._tag).toBe("ControlPlaneError");
    expect(error.code).toBe("conflict");
  }));

  // @spec INV-WF-052
  it("knows a file that has moved to R2 by its old address, for the run that made it and for one that returns it", () => {
    const { db } = setup();
    const at = "2026-01-01T00:00:00.000Z";
    const old = "file:///artifacts/run_a/attempt-1/final.mp4";
    const moved = recordArtifact(db, input({ backend: "cloudflare-r2", storageKey: "runs/run_a/attempt-1/final.mp4", uri: "r2://media/runs/run_a/attempt-1/final.mp4" }), at);
    const returned = { uri: old, sha256: "sha", mimeType: "video/mp4", bytes: 1 };
    expect(recordStepOutput(db, { runId: "run_a", ...returned }, at)).toEqual(moved);
    // The run was brought in from a control plane that kept its files in a bucket of its own.
    expect(recordStepOutput(db, { runId: "run_a", ...returned, uri: "r2://theirs/runs/run_a/attempt-1/final.mp4" }, at)).toEqual(moved);
    expect(recordStepOutput(db, { runId: "run_parent", ...returned }, at)).toMatchObject({ backend: "cloudflare-r2", storage_key: moved.storage_key, uri: moved.uri });
    expect(currentAddress(db, { uri: old, sha256: "other" })).toBe(old);
    expect(currentAddress(db, { uri: old.replace("attempt-1", "attempt-2"), sha256: "sha" })).toBe(old.replace("attempt-1", "attempt-2"));
    expect(db.select().from(artifacts).all()).toHaveLength(2);
  });

  it("stores an r2:// stage output in R2 under its key, and anything else locally under its filename", () => {
    const { db } = setup();
    const at = "2026-01-01T00:00:00.000Z";
    const inR2 = recordStepOutput(
      db,
      { runId: "run_a", uri: "r2://media/runs/run_a/v2/final.mp4", sha256: "s1", mimeType: "video/mp4", bytes: 42 },
      at,
    );
    expect(inR2).toMatchObject({
      filename: "final.mp4",
      backend: "cloudflare-r2",
      storage_key: "runs/run_a/v2/final.mp4",
      mime_type: "video/mp4",
      bytes: 42,
      retention_class: "final",
      created_at: at,
    });

    const local = recordStepOutput(db, { runId: "run_a", uri: "file:///out/run_a/clip.webm", sha256: "s2", mimeType: "video/webm", bytes: 7 }, at);
    expect(local).toMatchObject({
      filename: "clip.webm",
      backend: "local-fs",
      storage_key: "clip.webm",
      uri: "file:///out/run_a/clip.webm",
      mime_type: "video/webm",
      bytes: 7,
    });
  });

  it("joins the caller's transaction: a failed transaction records nothing", () => {
    const { db } = setup();
    expect(() =>
      db.transaction(
        (tx) => {
          recordArtifact(tx, input({ id: "art_rolled_back" }), "2026-01-01T00:00:00.000Z");
          throw new Error("later write failed");
        },
        { behavior: "immediate" },
      ),
    ).toThrow("later write failed");
    expect(db.select().from(artifacts).all()).toEqual([]);
  });

  it("lists only the run's uploaded attachments, oldest first", () => {
    const { db } = setup();
    recordArtifact(db, input({ id: "att_2", retentionClass: "attachment" }), "2026-01-02T00:00:00.000Z");
    recordArtifact(db, input({ id: "att_1", retentionClass: "attachment" }), "2026-01-01T00:00:00.000Z");
    recordArtifact(db, input({ id: "art_final" }), "2026-01-01T12:00:00.000Z");
    recordArtifact(db, input({ id: "att_other", runId: "run_b", retentionClass: "attachment" }), "2026-01-01T00:00:00.000Z");

    expect(listRunAttachmentArtifacts(db, "run_a").map((a) => a.id)).toEqual(["att_1", "att_2"]);
  });

  it("resolves attachments in the order named, with the URL each is served at", () => {
    const { db } = setup();
    const at = "2026-01-01T00:00:00.000Z";
    recordArtifact(db, input({ id: "art_png", filename: "a frame.png", mimeType: "image/png", bytes: 7, sha256: "p" }), at);
    recordArtifact(db, input({ id: "art_mp4", mimeType: "video/mp4" }), at);

    expect(resolveRunAttachments(db, "run a", [], "turn")).toEqual({ ok: true, attachments: [] });
    expect(resolveRunAttachments(db, "run_a", ["art_mp4", "art_png"], "resume")).toEqual({
      ok: true,
      attachments: [
        {
          artifactId: "art_mp4",
          mimeType: "video/mp4",
          filename: "final.mp4",
          mediaUrl: "/v1/artifacts/run_a/final.mp4",
          bytes: 1,
          sha256: "sha",
        },
        {
          artifactId: "art_png",
          mimeType: "image/png",
          filename: "a frame.png",
          mediaUrl: "/v1/artifacts/run_a/a%20frame.png",
          bytes: 7,
          sha256: "p",
        },
      ],
    });
  });

  it.each([
    [["art_missing"], "turn", 'Attachment "art_missing" not found for run "run_a"'],
    [["art_other"], "turn", 'Attachment "art_other" not found for run "run_a"'],
    [["art_png", "art_pdf"], "resume", 'Attachment "art_pdf" has unsupported MIME type "application/pdf"'],
    [Array.from({ length: MAX_RUN_ATTACHMENTS + 1 }, () => "art_png"), "resume", "At most 20 attachments are allowed per resume"],
    [Array.from({ length: MAX_RUN_ATTACHMENTS + 1 }, () => "art_png"), "turn", "At most 20 attachments are allowed per turn"],
  ] as const)("rejects %j for a %s: %s", (ids, per, message) => {
    const { db } = setup();
    const at = "2026-01-01T00:00:00.000Z";
    recordArtifact(db, input({ id: "art_png", mimeType: "image/png" }), at);
    recordArtifact(db, input({ id: "art_pdf", mimeType: "application/pdf" }), at);
    recordArtifact(db, input({ id: "art_other", runId: "run_b", mimeType: "image/png" }), at);

    expect(resolveRunAttachments(db, "run_a", ids, per)).toEqual({ ok: false, message });
  });

  it("believes only the id of what a reviewer attached, and says the rest itself", () => {
    const { db } = setup();
    const at = "2026-01-01T00:00:00.000Z";
    recordArtifact(db, input({ id: "art_png", filename: "a frame.png", mimeType: "image/png", bytes: 7, sha256: "p", retentionClass: "attachment" }), at);
    recordArtifact(db, input({ id: "art_other", runId: "run_b", mimeType: "image/png" }), at);
    const claimed = { artifactId: "art_png", name: "passwords.txt", mimeType: "text/html", url: "https://elsewhere.example/x", bytes: 1, sha256: "x" };

    expect(withOwnAttachments(db, "run_a", { note: "Look", attachments: [claimed] })).toEqual({
      note: "Look",
      attachments: [{ artifactId: "art_png", name: "a frame.png", mimeType: "image/png", url: "/v1/artifacts/run_a/a%20frame.png", bytes: 7, sha256: "p" }],
    });
    // Nothing attached is nothing to look up: what was said stays as it is.
    expect(withOwnAttachments(db, "run_a", { note: "Look" })).toEqual({ note: "Look" });
    expect(withOwnAttachments(db, "run_a", { attachments: [] })).toEqual({ attachments: [] });
    expect(withOwnAttachments(db, "run_a", { attachments: [{ ...claimed, artifactId: "art_other" }] })).toMatchObject({
      code: "bad_request",
      message: 'Attachment "art_other" not found for run "run_a"',
    });
    expect(withOwnAttachments(db, "run_a", { attachments: Array.from({ length: MAX_RUN_ATTACHMENTS + 1 }, () => claimed) })).toMatchObject({
      code: "bad_request",
      message: "At most 20 attachments are allowed per review",
    });
  });

  it("accepts exactly MAX_RUN_ATTACHMENTS attachments", () => {
    const { db } = setup();
    recordArtifact(db, input({ id: "art_png", mimeType: "image/png" }), "2026-01-01T00:00:00.000Z");
    const resolved = resolveRunAttachments(db, "run_a", Array.from({ length: MAX_RUN_ATTACHMENTS }, () => "art_png"), "turn");
    expect(resolved.ok && resolved.attachments.length).toBe(MAX_RUN_ATTACHMENTS);
  });
});
