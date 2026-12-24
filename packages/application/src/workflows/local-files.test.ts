/** Moving finished files to R2, on a real disk and database, with an R2 on localhost. */
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";
import { defaultFactorifyConfig, type FactorifyConfig } from "@factorify/config";
import { listSettledRuns, OPEN_RUN_STATUSES, openAttempt, PLACE_SQL, recordArtifact, sha256Hex, TERMINAL_RUN_STATUSES } from "@domains/factory-runs";
import { insertRuns } from "@domains/factory-runs/testing";
import { fakeR2Config, openFakeR2, tempDir } from "@factorify/testing/testing";
import { vi } from "vitest";
import { locateRunArtifact } from "./artifacts";
import { makeLocalFileMover, runLocalFileMover } from "./local-files";
import { sweepControlPlane } from "./maintenance";
import { fixedConfigStore, openUseCaseTestDeps } from "../platform/testing";

const disk = vi.hoisted((): { freeGb: () => number } => ({ freeGb: () => 500 }));
vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
  statfs: () => Promise.resolve({ bavail: disk.freeGb(), bsize: 1024 ** 3 }),
}));

afterEach(() => {
  disk.freeGb = () => 500;
});

const decodePass = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ movedFiles: Schema.Number, movedBytes: Schema.Number, refusedFiles: Schema.Number, failedFiles: Schema.Number, freeGb: Schema.Number, problems: Schema.NullOr(Schema.String) }),
  ),
);

/** Files written by a test are older than what counts as still being written. */
const NOW = new Date(Date.now() + 3_600_000);
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86_400_000).toISOString();
const later = (hours: number) => new Date(NOW.getTime() + hours * 3_600_000);

const setup = (storage: Partial<FactorifyConfig["storage"]> = {}, options: { readonly r2?: false } = {}) => Effect.gen(function* () {
  const config = { ...defaultFactorifyConfig, storage: { ...defaultFactorifyConfig.storage, moveLocalFilesToR2: true, localFilesMaxAgeDays: 7, ...storage } };
  const r2 = yield* Effect.promise(() => openFakeR2());
  vi.stubGlobal("fetch", r2.fetch);
  const { db, deps: all } = yield* openUseCaseTestDeps(fixedConfigStore(config));
  const root = tempDir();
  const artifactsRoot = join(root, "artifacts");
  const deps = { ...all, artifactsRoot, ...(options.r2 === false ? {} : { r2Config: fakeR2Config }) };

  const addRun = (id: string, status: string, updatedAt: string, parent?: string) =>
    insertRuns(db.orm, { id, status, parent_run_id: parent, root_run_id: parent ?? id, created_at: updatedAt, updated_at: updatedAt });
  /** A file on the disk, recorded against its run unless `record` says otherwise. */
  const addFile = (path: string, text = path, record: { readonly runId?: string; readonly sha256?: string } | false = {}) => {
    const full = join(artifactsRoot, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
    const [runId = "", , filename = ""] = path.split("/");
    if (record) {
      recordArtifact(
        db.orm,
        { runId: record.runId ?? runId, filename, mimeType: "text/markdown", backend: "local-fs", storageKey: filename, uri: `file://${full}`, sha256: record.sha256 ?? sha256Hex(text), bytes: text.length, retentionClass: "final" },
        daysAgo(30),
      );
    }
    return full;
  };
  const onDisk = () => (existsSync(artifactsRoot) ? readdirSync(artifactsRoot, { recursive: true, withFileTypes: true }).filter((entry) => !entry.isDirectory()).map((entry) => join(entry.parentPath, entry.name).slice(artifactsRoot.length + 1)).sort() : []);
  const uris = () => db.raw.prepare(`SELECT uri FROM artifacts ORDER BY rowid`).all().map(({ uri }) => String(uri));
  const passes = () => db.raw.prepare(`SELECT payload_json FROM factory_events WHERE event_type = 'local_files_moved' ORDER BY rowid`).all().map((row) => decodePass(row["payload_json"]));
  const alerts = () => db.raw.prepare(`SELECT detail FROM alerts ORDER BY rowid`).all().map((row) => String(row["detail"]));
  const served = (runId: string, filename: string) => Effect.map(locateRunArtifact(deps, runId, filename), ({ source }) => source);
  const mover = () => {
    const pass = makeLocalFileMover(deps);
    return (now = NOW) => pass(now);
  };
  return { db, deps, r2, artifactsRoot, addRun, addFile, onDisk, uris, passes, alerts, served, mover, pass: mover() };
});

describe("moving finished files to R2", () => {
  // @spec INV-WF-050, INV-WF-052
  it.effect("moves every file of runs closed long enough ago, however they ended, and serves them where they were", () => Effect.gen(function* () {
    const t = yield* setup();
    for (const status of TERMINAL_RUN_STATUSES) {
      t.addRun(status, status, daysAgo(8));
      t.addFile(`${status}/attempt-1/post.md`);
    }
    // Uploaded by an operator, and published by a step that returned something else.
    t.addFile("passed/attachments/att_1-frame.png");
    const started = daysAgo(9);
    openAttempt(t.db.orm, { runId: "passed", attempt: 1, workerId: "w1", stageId: "draw", at: started });
    yield* t.deps.runEnrichments.upsertForRun({ runId: "passed", factoryId: "f1", input: { enricherId: "core-media-probe", itemsJson: '[{"filename":"slide.png"}]' } });
    t.addFile("passed/attempt-1/slide.png", "a slide", false);
    t.db.raw.prepare(`UPDATE factory_runs SET final_artifact_uri = ?, final_artifact_sha256 = ? WHERE id = 'passed'`).run(t.uris()[0] ?? "", sha256Hex("passed/attempt-1/post.md"));

    yield* t.pass();

    expect(t.onDisk()).toEqual([]);
    expect(readdirSync(t.artifactsRoot)).toEqual([]);
    expect(t.r2.objects.get("runs/passed/attempt-1/post.md")?.toString()).toBe("passed/attempt-1/post.md");
    expect(t.r2.objects.size).toBe(TERMINAL_RUN_STATUSES.length + 2);
    expect(yield* t.served("passed", "post.md")).toMatchObject({ kind: "r2", key: "runs/passed/attempt-1/post.md" });
    expect(yield* t.served("passed", "att_1-frame.png")).toMatchObject({ kind: "r2", key: "runs/passed/attachments/att_1-frame.png" });
    expect(yield* t.served("passed", "slide.png")).toMatchObject({ kind: "r2", key: "runs/passed/attempt-1/slide.png" });
    expect(t.db.raw.prepare(`SELECT backend, storage_key, uri FROM artifacts WHERE run_id = 'failed'`).get()).toEqual({
      backend: "cloudflare-r2",
      storage_key: "runs/failed/attempt-1/post.md",
      uri: "r2://media/runs/failed/attempt-1/post.md",
    });
    expect(t.db.raw.prepare(`SELECT final_artifact_uri, updated_at FROM factory_runs WHERE id = 'passed'`).get()).toEqual({
      final_artifact_uri: "r2://media/runs/passed/attempt-1/post.md",
      updated_at: daysAgo(8),
    });
    expect(t.passes()).toEqual([
      { movedFiles: 8, movedBytes: [...t.r2.objects.values()].reduce((sum, { length }) => sum + length, 0), refusedFiles: 0, failedFiles: 0, freeGb: 500, problems: null },
    ]);
    expect(t.alerts()).toEqual([]);
    yield* t.pass(later(1));
    expect(t.passes()).toHaveLength(1);
  }));

  it.effect("also corrects what a parent recorded of its child's file", () => Effect.gen(function* () {
    const t = yield* setup();
    t.addRun("parent", "passed", daysAgo(8));
    t.addRun("child", "passed", daysAgo(8), "parent");
    const path = t.addFile("child/attempt-1/film.md");
    recordArtifact(t.db.orm, { runId: "parent", filename: "film.md", mimeType: "text/markdown", backend: "local-fs", storageKey: "film.md", uri: `file://${path}`, sha256: sha256Hex("child/attempt-1/film.md"), bytes: 1, retentionClass: "final" }, daysAgo(8));
    yield* t.pass();
    expect(t.onDisk()).toEqual([]);
    expect(yield* t.served("parent", "film.md")).toMatchObject({ kind: "r2", key: "runs/child/attempt-1/film.md" });
  }));

  // @spec INV-WF-053
  it.effect("touches nothing while the switch is off", () => Effect.gen(function* () {
    const t = yield* setup({ moveLocalFilesToR2: false, localFilesMinFreeGb: 9000 });
    t.addRun("old", "passed", daysAgo(400));
    t.addFile("old/attempt-1/post.md");
    yield* t.pass();
    yield* sweepControlPlane(t.deps, NOW);
    expect(t.onDisk()).toEqual(["old/attempt-1/post.md"]);
    expect(t.uris()).toEqual([`file://${t.artifactsRoot}/old/attempt-1/post.md`]);
    expect([t.r2.requests, t.passes(), t.alerts()]).toEqual([[], [], []]);
  }));

  // @spec INV-WF-053
  it.effect("changes nothing without R2, and says so once", () => Effect.gen(function* () {
    const t = yield* setup({}, { r2: false });
    t.addRun("old", "passed", daysAgo(400));
    t.addFile("old/attempt-1/post.md");
    yield* t.pass();
    yield* t.pass(later(100));
    expect(t.onDisk()).toEqual(["old/attempt-1/post.md"]);
    expect(t.alerts()).toEqual([expect.stringContaining("R2_ACCOUNT_ID")]);
    expect(yield* t.served("old", "post.md")).toMatchObject({ kind: "local" });
  }));

  // @spec INV-WF-053
  it.effect("deletes what an upload that was cut short has left once nothing was written to it for a day, also where files stay on the disk", () => Effect.gen(function* () {
    const t = yield* setup({ moveLocalFilesToR2: false }, { r2: false });
    t.addRun("open", "running", daysAgo(0));
    t.addFile("open/attempt-1/post.md");
    // An import gives a file the age of the one it copies before the file is whole.
    utimesSync(t.addFile("open/attempt-1/.0b1c.part", "half", false), 1, 1);
    t.addFile("open/notes/.0b1c.part", "mine", false);
    yield* t.pass(later(22));
    expect(t.onDisk()).toEqual(["open/attempt-1/.0b1c.part", "open/attempt-1/post.md", "open/notes/.0b1c.part"]);
    yield* t.pass(later(46));
    expect(t.onDisk()).toEqual(["open/attempt-1/post.md", "open/notes/.0b1c.part"]);
  }));

  // @spec INV-WF-051
  it.effect("leaves open runs, their relatives, runs closed lately and what is no run's file", () => Effect.gen(function* () {
    // A full disk, so that age protects nothing.
    const t = yield* setup({ localFilesMinFreeGb: 9000 });
    for (const status of OPEN_RUN_STATUSES) {
      t.addRun(status, status, daysAgo(400));
      t.addFile(`${status}/attempt-1/post.md`);
    }
    t.addRun("open-parent", "sleeping", daysAgo(400));
    for (const child of ["child-a", "child-b"]) {
      t.addRun(child, "passed", daysAgo(400), "open-parent");
      t.addFile(`${child}/attempt-1/post.md`);
    }
    t.addRun("parent-of-open", "failed", daysAgo(400));
    t.addRun("abandoned", "running", daysAgo(400), "parent-of-open");
    t.addFile("parent-of-open/attempt-1/post.md");
    t.addFile("not-a-run/attempt-1/post.md", "mine", false);
    t.addRun("closed", "passed", daysAgo(400));
    // Half an upload, a file Factorify did not put there, and links.
    t.addFile("closed/attempt-1/.0b1c.part", "half", false);
    t.addFile("closed/notes/post.md", "mine", false);
    t.addFile("closed/loose.md", "mine", false);
    const outside = join(t.artifactsRoot, "..", "outside");
    mkdirSync(join(outside, "attempt-1"), { recursive: true });
    writeFileSync(join(outside, "attempt-1", "secret.md"), "secret");
    symlinkSync(join(outside, "attempt-1", "secret.md"), join(t.artifactsRoot, "closed", "attempt-1", "linked.md"));
    symlinkSync(join(outside, "attempt-1"), join(t.artifactsRoot, "closed", "attempt-2"));
    t.addRun("linked-run", "passed", daysAgo(400));
    symlinkSync(outside, join(t.artifactsRoot, "linked-run"));
    const before = t.onDisk();
    yield* t.pass();
    expect(t.onDisk()).toEqual(before);
    expect(t.r2.requests).toEqual([]);
    expect(readFileSync(join(outside, "attempt-1", "secret.md"), "utf8")).toBe("secret");
    expect(t.uris().every((uri) => uri.startsWith("file://"))).toBe(true);
  }));

  it.effect("goes by age alone without a minimum of free disk, and below one takes the oldest until there is room", () => Effect.gen(function* () {
    const byAge = yield* setup();
    byAge.addRun("young", "passed", daysAgo(6));
    byAge.addFile("young/attempt-1/post.md");
    disk.freeGb = () => 0;
    yield* byAge.pass();
    expect(byAge.onDisk()).toEqual(["young/attempt-1/post.md"]);

    const t = yield* setup({ localFilesMinFreeGb: 10 });
    for (const [id, days] of [["newest", 1], ["oldest", 3], ["middle", 2]] as const) {
      t.addRun(id, "passed", daysAgo(days));
      t.addFile(`${id}/attempt-1/post.md`);
    }
    disk.freeGb = () => 10 - t.onDisk().length + 1;
    yield* t.pass();
    expect(t.onDisk()).toEqual(["newest/attempt-1/post.md"]);
    expect(t.r2.uploads()).toEqual(["runs/oldest/attempt-1/post.md", "runs/middle/attempt-1/post.md"]);
  }));

  it.effect("does not take a file that was only just written", () => Effect.gen(function* () {
    const t = yield* setup();
    t.addRun("old", "passed", daysAgo(8));
    t.addFile("old/attempt-1/post.md");
    yield* t.pass(new Date());
    expect(t.onDisk()).toEqual(["old/attempt-1/post.md"]);
  }));

  // @spec INV-WF-050
  it.effect("leaves a file that is not what was recorded, or not what R2 has under its name, and says so once", () => Effect.gen(function* () {
    const t = yield* setup();
    t.addRun("old", "passed", daysAgo(8));
    t.addFile("old/attempt-1/changed.md", "edited since", { sha256: sha256Hex("as published") });
    t.addFile("old/attempt-1/taken.md", "mine");
    t.addFile("old/attempt-1/fine.md");
    t.r2.objects.set("runs/old/attempt-1/taken.md", Buffer.from("somebody else's"));
    yield* t.pass();
    yield* t.pass(later(1));
    expect(t.onDisk()).toEqual(["old/attempt-1/changed.md", "old/attempt-1/taken.md"]);
    expect(t.r2.objects.get("runs/old/attempt-1/taken.md")?.toString()).toBe("somebody else's");
    expect(t.r2.uploads()).toEqual(["runs/old/attempt-1/fine.md"]);
    expect(t.passes()).toMatchObject([{ movedFiles: 1, refusedFiles: 2 }]);
    expect(t.passes()[0]?.problems).toContain("old/attempt-1/changed.md: its record has another sha256");
    expect(t.alerts()).toHaveLength(1);
    expect(yield* t.served("old", "taken.md")).toMatchObject({ kind: "local" });
  }));

  // @spec INV-WF-050
  it.effect.each([403, 503])("keeps the file when R2 answers an upload with %s, and tries the others once R2 has had time", (status) => Effect.gen(function* () {
    const t = yield* setup();
    t.addRun("old", "passed", daysAgo(8));
    for (const name of ["a.md", "b.md"]) t.addFile(`old/attempt-1/${name}`);
    t.r2.behaviour.refuse = (method) => (method === "PUT" ? status : undefined);
    yield* t.pass();
    expect(t.onDisk()).toHaveLength(2);
    expect(t.uris().every((uri) => uri.startsWith("file://"))).toBe(true);
    expect(t.r2.uploads()).toHaveLength(1);
    expect(t.passes()).toMatchObject([{ movedFiles: 0, failedFiles: 1 }]);
    expect(t.passes()[0]?.problems).toContain(String(status));
    expect(t.alerts()).toEqual([expect.stringContaining(String(status))]);

    t.r2.behaviour.refuse = undefined;
    yield* t.pass(new Date(NOW.getTime() + 60_000));
    expect(t.r2.uploads()).toHaveLength(1);
    yield* t.pass(later(1));
    expect(t.onDisk()).toHaveLength(1);
    yield* t.pass(later(25));
    expect(t.onDisk()).toEqual([]);
  }));

  // @spec INV-WF-050
  it.effect.each([
    ["other bytes", (bytes: Buffer) => Buffer.from(bytes).fill(0, 0, 1)],
    ["only a part", (bytes: Buffer) => bytes.subarray(1)],
  ] as const)("keeps the file when R2 gives back %s", ([, corrupt]) => Effect.gen(function* () {
    const t = yield* setup();
    t.addRun("old", "passed", daysAgo(8));
    t.addFile("old/attempt-1/post.md");
    t.r2.behaviour.corrupt = corrupt;
    yield* t.pass();
    expect(t.onDisk()).toEqual(["old/attempt-1/post.md"]);
    expect(yield* t.served("old", "post.md")).toMatchObject({ kind: "local" });
    expect(t.passes()).toMatchObject([{ movedFiles: 0, refusedFiles: 1 }]);
    expect(t.passes()[0]?.problems).toContain("did not give the same bytes back");
  }));

  // @spec INV-WF-050, INV-WF-052
  it.effect("can still serve a file when it stops between the records and the deletion, and finishes without another upload", () => Effect.gen(function* () {
    const t = yield* setup();
    t.addRun("old", "passed", daysAgo(8));
    t.addFile("old/attempt-1/post.md");
    const folder = join(t.artifactsRoot, "old", "attempt-1");
    // Nothing can be deleted from the folder, so the move ends right after its records are saved.
    chmodSync(folder, 0o555);
    yield* t.pass();
    expect(t.onDisk()).toEqual(["old/attempt-1/post.md"]);
    expect(yield* t.served("old", "post.md")).toMatchObject({ kind: "r2", key: "runs/old/attempt-1/post.md" });
    chmodSync(folder, 0o755);
    // A control plane that has started again.
    yield* t.mover()();
    expect(t.onDisk()).toEqual([]);
    expect(readdirSync(t.artifactsRoot)).toEqual([]);
    expect(t.r2.uploads()).toHaveLength(1);
  }));

  // @spec INV-WF-050
  it.effect("finishes a move that stopped after the upload, without another", () => Effect.gen(function* () {
    const t = yield* setup();
    t.addRun("old", "passed", daysAgo(8));
    t.addFile("old/attempt-1/post.md");
    t.r2.objects.set("runs/old/attempt-1/post.md", Buffer.from("old/attempt-1/post.md"));
    yield* t.pass();
    expect(t.onDisk()).toEqual([]);
    expect(t.r2.uploads()).toEqual([]);
    expect(yield* t.served("old", "post.md")).toMatchObject({ kind: "r2" });
  }));

  // @spec INV-WF-050
  it.effect("keeps a file that changes while it is being moved", () => Effect.gen(function* () {
    const t = yield* setup();
    t.addRun("old", "passed", daysAgo(8));
    const path = t.addFile("old/attempt-1/post.md");
    t.r2.behaviour.onStored = () => appendFileSync(path, " and more");
    yield* t.pass();
    expect(readFileSync(path, "utf8")).toBe("old/attempt-1/post.md and more");
    expect(t.uris()).toEqual([`file://${path}`]);
    expect(t.passes()).toMatchObject([{ movedFiles: 0, refusedFiles: 1 }]);
  }));

  // @spec INV-WF-051
  it.effect.each(["old", "child"])("keeps the file when its run, or one below it, is opened again during the upload (%s)", (reopened) => Effect.gen(function* () {
    const t = yield* setup();
    t.addRun("old", "failed", daysAgo(8));
    t.addRun("child", "passed", daysAgo(8), "old");
    const path = t.addFile("old/attempt-1/post.md");
    t.r2.behaviour.onStored = () => void t.db.raw.prepare(`UPDATE factory_runs SET status = 'queued' WHERE id = ?`).run(reopened);
    yield* t.pass();
    expect(t.onDisk()).toEqual(["old/attempt-1/post.md"]);
    expect(t.uris()).toEqual([`file://${path}`]);
    expect(t.passes()).toEqual([]);
  }));

  // @spec INV-WF-050
  it.effect("holds up nothing else while an upload takes long, starts no second pass, and keeps the file when it is stopped", () => Effect.gen(function* () {
    const t = yield* setup();
    t.addRun("old", "passed", daysAgo(8));
    t.addFile("old/attempt-1/post.md");
    t.addRun("asleep", "sleeping", daysAgo(1));
    t.db.raw
      .prepare(`INSERT INTO workflow_journal (id, run_id, activity_name, idempotency_key, status, wake_at, kind, started_seq, awaited, created_at, updated_at) VALUES ('j', 'asleep', 'nap', 'k', 'sleeping', ?, 'timer', 1, 1, ?, ?)`)
      .run(daysAgo(1), daysAgo(1), daysAgo(1));
    t.r2.behaviour.hold = new Promise(() => undefined);
    yield* TestClock.setTime(NOW.getTime());
    const loop = yield* Effect.forkChild(runLocalFileMover(t.deps));
    yield* Effect.promise(() => vi.waitFor(() => expect(t.r2.requests).toHaveLength(1)));
    yield* sweepControlPlane(t.deps, NOW);
    yield* TestClock.adjust("1 hour");
    yield* Fiber.interrupt(loop);
    expect(t.db.raw.prepare(`SELECT status FROM factory_runs WHERE id = 'asleep'`).get()).toEqual({ status: "queued" });
    expect(t.r2.requests).toHaveLength(1);
    expect(t.onDisk()).toEqual(["old/attempt-1/post.md"]);
    expect(t.uris()[0]).toMatch(/^file:/);
  }));

  /**
   * On macOS the two runs have one folder, on Linux two. Either way none of it may move: what a
   * control plane does must not depend on what it finds out about its disk.
   */
  // @spec INV-WF-051
  it.effect("leaves the files of a run whose id another run has in other letters", () => Effect.gen(function* () {
    const t = yield* setup({ localFilesMinFreeGb: 9000 });
    t.addRun("Post-1", "passed", daysAgo(400));
    t.addRun("post-1", "running", daysAgo(1));
    t.addFile("Post-1/attempt-1/closed.md");
    t.addFile("post-1/attempt-1/open.md");
    const before = t.onDisk();
    yield* t.pass();
    expect(t.onDisk()).toEqual(before);
    expect(t.r2.requests).toEqual([]);
    expect(t.uris().every((uri) => uri.startsWith("file://"))).toBe(true);
    expect(t.passes()[0]?.problems).toContain("run post-1 has the same folder");
  }));

  // @spec INV-WF-051
  it.effect("leaves a file when such a run appears during the upload", () => Effect.gen(function* () {
    const t = yield* setup();
    t.addRun("Post-1", "passed", daysAgo(8));
    t.addFile("Post-1/attempt-1/post.md");
    t.r2.behaviour.onStored = () => t.addRun("post-1", "queued", daysAgo(0));
    yield* t.pass();
    expect(t.onDisk()).toEqual(["Post-1/attempt-1/post.md"]);
    expect(t.uris()[0]).toMatch(/^file:/);
    expect(t.passes()).toMatchObject([{ movedFiles: 0, refusedFiles: 1 }]);
  }));

  // @spec INV-WF-051
  it.effect.each([
    ["another case", "clip.md"],
    ["a letter that Unicode takes for the same", "Mar\u212a.md"],
  ] as const)("leaves a file that a record names in %s", ([, recorded]) => Effect.gen(function* () {
    const t = yield* setup();
    t.addRun("old", "passed", daysAgo(8));
    const name = recorded === "clip.md" ? "Clip.md" : "Mark.md";
    const path = t.addFile(`old/attempt-1/${name}`, "same");
    recordArtifact(t.db.orm, { runId: "old", filename: recorded, mimeType: "text/markdown", backend: "local-fs", storageKey: recorded, uri: `file://${dirname(path)}/${recorded}`, sha256: sha256Hex("same"), bytes: 4, retentionClass: "final" }, daysAgo(8));
    yield* t.pass();
    expect(t.onDisk()).toEqual([`old/attempt-1/${name}`]);
    expect(t.r2.requests).toEqual([]);
    expect(t.passes()[0]?.problems).toContain("is the same file");
  }));

  // @spec INV-WF-050
  it.effect("records a file that nothing named, and serves it without the run's history", () => Effect.gen(function* () {
    const t = yield* setup();
    t.addRun("old", "passed", daysAgo(8));
    t.addFile("old/attempt-1/slide.png", "a slide", false);
    // A later attempt returned another file of that name, which is the one to serve.
    t.addFile("old/attempt-2/post.md", "second");
    const written = new Date(NOW.getTime() - 31 * 86_400_000);
    utimesSync(t.addFile("old/attempt-1/post.md", "first", false), written, written);
    yield* t.pass();
    expect(t.onDisk()).toEqual([]);
    const kept = yield* t.deps.runArtifacts.listForRun("old");
    expect(kept.find(({ filename }) => filename === "slide.png")).toMatchObject({
      mime_type: "image/png",
      backend: "cloudflare-r2",
      uri: "r2://media/runs/old/attempt-1/slide.png",
      sha256: sha256Hex("a slide"),
      bytes: 7,
      retention_class: "final",
    });
    expect(kept).toHaveLength(3);
    expect(yield* t.served("old", "slide.png")).toMatchObject({ kind: "r2", key: "runs/old/attempt-1/slide.png" });
    expect(yield* t.served("old", "post.md")).toMatchObject({ kind: "r2", key: "runs/old/attempt-2/post.md" });
  }));

  // @spec INV-WF-051
  it.effect("does not read or upload the other files of a run that was opened again", () => Effect.gen(function* () {
    const t = yield* setup();
    t.addRun("old", "failed", daysAgo(8));
    for (const name of ["a.md", "b.md", "c.md"]) t.addFile(`old/attempt-1/${name}`);
    t.r2.behaviour.onStored = () => {
      t.db.raw.exec(`UPDATE factory_runs SET status = 'queued'`);
      // To read one of them would now be a failure.
      for (const file of t.onDisk()) chmodSync(join(t.artifactsRoot, file), 0);
    };
    yield* t.pass();
    expect(t.r2.uploads()).toHaveLength(1);
    expect(t.onDisk()).toHaveLength(3);
    // Nothing was refused, so none was read.
    expect(t.passes()).toEqual([]);
  }));

  it.effect("goes on after a clock that was far ahead has been put right", () => Effect.gen(function* () {
    const t = yield* setup();
    t.addRun("old", "passed", daysAgo(8));
    for (const name of ["a.md", "b.md"]) t.addFile(`old/attempt-1/${name}`);
    t.r2.behaviour.refuse = () => 503;
    yield* t.pass(later(24 * 365));
    expect(t.passes()).toMatchObject([{ failedFiles: 1 }]);
    t.r2.behaviour.refuse = undefined;
    yield* t.pass();
    expect(t.onDisk()).toEqual([]);
  }));

  it.effect("takes little time over a tree of thousands of runs and a long list of records", () => Effect.gen(function* () {
    const t = yield* setup();
    const runs = 5000;
    t.db.raw.exec("BEGIN");
    for (let n = 0; n < runs; n += 1) t.addRun(`run-${n}`, "passed", daysAgo(8), n === 0 ? undefined : "run-0");
    t.db.raw.exec("COMMIT");
    const ids = Array.from({ length: runs }, (_, n) => `run-${n}`);
    const started = performance.now();
    expect(yield* listSettledRuns(t.db.orm, ids)).toHaveLength(runs);
    // One tree at a time for each run took seconds.
    expect(performance.now() - started).toBeLessThan(1000);
    const plan = t.db.raw
      .prepare(`EXPLAIN QUERY PLAN SELECT id FROM artifacts WHERE ${PLACE_SQL} = 'x' OR (run_id = 'x' AND ${PLACE_SQL} GLOB 'y')`)
      .all()
      .map(({ detail }) => String(detail));
    expect(plan.join()).toContain("idx_artifacts_place");
    expect(plan.join()).not.toContain("SCAN");
  }));

  it.effect("moves a batch at a time", () => Effect.gen(function* () {
    const t = yield* setup();
    t.addRun("old", "passed", daysAgo(8));
    for (let n = 0; n < 60; n += 1) t.addFile(`old/attempt-1/page-${n}.md`);
    yield* t.pass();
    expect(t.onDisk()).toHaveLength(10);
    yield* t.pass();
    expect(t.onDisk()).toEqual([]);
  }), { timeout: 30_000 });
});
