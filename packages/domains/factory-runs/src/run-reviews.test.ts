import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { makeAnnotations } from "@domains/annotations";
import { inTransaction } from "@factorify/runtime";
import type { EntryKind, EntryOutcome, ReviewFile, Wait } from "@factorify/sdk/protocol";
import { run } from "@factorify/testing/testing";
import { openReviewGate } from "./approval-gates";
import { makeDurableWorkflow } from "./durable-workflow";
import { recordArtifact } from "./run-artifacts";
import { findEntry, finishEntry, restartEntry, startEntry } from "./run-entries";
import type { RunRemark } from "./run-requests";
import { annotateRun, makeRunReviews } from "./run-reviews";
import { RUN_STATUSES } from "./run-status";
import { runEnrichments } from "./schema";
import { createRunEnrichmentsFactory, failureCode, holdAtReview, openDurableWorkflowDb, runState, seedRun } from "./testing";

/** A run `r1` of the factory `films`, whose clock is `minute`: what is done one after the other happens a minute apart. */
const setup = () => {
  const { raw, db } = openDurableWorkflowDb();
  seedRun(raw, { id: "r1", factoryId: "films", score: 91, createdAt: "2026-12-21T00:00:00.000Z" });
  const annotate = (remark: RunRemark) => inTransaction(db, (tx) => annotateRun(tx, remark, new Date().toISOString()));
  const reviews = { ...makeRunReviews(db), annotate };
  let minute = 0;
  const now = () => `2026-12-21T00:${String((minute += 1)).padStart(2, "0")}:00.000Z`;

  const start = (name: string, kind: EntryKind = "step", wait?: Wait) => startEntry(db, { runId: "r1", name, kind, attempt: 1, workerId: "w1", at: now(), wait });
  const finish = (name: string, outcome: EntryOutcome, more: { readonly score?: number; readonly blockers?: number; readonly file?: string } = {}) => {
    const entry = findEntry(db, "r1", name);
    if (!entry) throw new Error(`${name} was not started`);
    const { file, ...verdict } = more;
    const artifact = file === undefined ? undefined : { uri: `file:///media/r1/attempt-1/${file}`, sha256: `sha-${file}`, mimeType: mimeOf(file), bytes: 10 };
    finishEntry(db, entry, { outcome, at: now(), artifact, ...verdict });
    if (artifact) record(file ?? "", artifact.uri);
  };
  const done = (name: string, value: Parameters<typeof finish>[1] & { readonly ok: true }, more?: Parameters<typeof finish>[2]) => {
    start(name);
    finish(name, value, more);
  };
  /** A step's result, or a file a person attached. */
  const record = (name: string, uri = `file:///media/r1/attempt-1/${name}`, retentionClass = "final") =>
    recordArtifact(db, { runId: "r1", filename: name, mimeType: mimeOf(name), backend: "local-fs", storageKey: name, uri, sha256: `sha-${name}`, bytes: 10, retentionClass }, now());
  /** What a worker measures of a film, picture or sound it publishes. */
  const measure = (filename: string, step?: string, more: object = {}) => {
    const at = now();
    const item = { index: 0, filename, mediaKind: "x", mimeType: mimeOf(filename), sizeBytes: 10, ...(step ? { step } : {}), ...more };
    const label = { run_id: "r1", factory_id: "films", enricher_id: "core-media-probe", artifact_sha256: `sha-${filename}`, items_json: JSON.stringify([item]), created_at: at, updated_at: at };
    db.insert(runEnrichments).values(createRunEnrichmentsFactory(label)).run();
  };
  const subject = async (entry?: string) => {
    const found = await run(reviews.subject("r1", entry));
    if (!found) throw new Error("There is no such run");
    return found;
  };
  return { raw, db, reviews, start, finish, done, record, measure, subject, now };
};

const mimeOf = (name: string): string => (name.endsWith(".mp4") ? "video/mp4" : name.endsWith(".mp3") ? "audio/mpeg" : name.endsWith(".png") ? "image/png" : "application/json");
const names = (files: ReadonlyArray<ReviewFile>) => files.map(({ name }) => name);

describe("what a person is shown of a run", () => {
  it("is what it was asked for, what it has made, and the review that waits", async () => {
    const { raw, db, start, finish, done, subject } = setup();
    raw.prepare(`UPDATE factory_runs SET manifest_json = ?, arm_id = 'warm' WHERE id = 'r1'`).run(JSON.stringify({ payload: { topic: "tea" }, workflow: { name: "film", version: 1 } }));
    done("script", { ok: true, value: { value: { lines: ["Hi"] }, thread: { instanceId: "claude", model: "opus", sessionId: "s1", turn: 1 } } });
    done("script##job", { ok: true, value: "a note of the step" });
    start("check", "eval");
    const criteria = [{ id: "hands", score: 60, passed: false, evidence: "Six fingers" }];
    finish("check", { ok: true, value: { score: 60, blockers: 1, criteria } }, { score: 60, blockers: 1 });
    start("rest", "timer", { kind: "timer", name: "rest", durationMs: 1 });
    finish("rest", { ok: true, value: null });
    start("optional");
    finish("optional", { ok: false, error: { signature: "no_model", message: "Not today" } });
    start("cut", "review", { kind: "review", name: "cut", rewindTo: "script", show: { ask: "Is it warm?" }, page: "film" });
    const approvalId = holdAtReview(db, { runId: "r1", gateId: "cut", factoryId: "films" });

    expect(await subject()).toEqual({
      run: { id: "r1", factoryId: "films", title: "Run", status: "waiting-human-review", ended: false, armId: "warm", input: { topic: "tea" }, score: 91, createdAt: "2026-12-21T00:00:00.000Z" },
      page: "film",
      show: { ask: "Is it warm?" },
      review: { approvalId, name: "cut", steps: ["script", "optional"], sendsBackTo: "script" },
      steps: [
        { name: "script", kind: "step", value: { lines: ["Hi"] }, error: null, score: null, blockers: null, criteria: [] },
        { name: "check", kind: "eval", value: { score: 60, blockers: 1, criteria }, error: null, score: 60, blockers: 1, criteria },
        { name: "optional", kind: "step", value: null, error: { signature: "no_model", message: "Not today" }, score: null, blockers: null, criteria: [] },
      ],
      files: [],
      main: [],
    });
  });

  it("holds the review a run ended with, and no way back once it has ended", async () => {
    const { raw, db, start, done, subject } = setup();
    done("cut", { ok: true, value: "v1" });
    start("look", "review", { kind: "review", name: "look", show: "v1", page: "film" });
    await run(makeDurableWorkflow(db).resolveApprovalGate(holdAtReview(db, { runId: "r1", gateId: "look" }), { decision: "approved", reviewer: "ann" }));
    raw.prepare(`UPDATE factory_runs SET status = 'passed' WHERE id = 'r1'`).run();
    expect(await subject()).toMatchObject({ run: { status: "passed", ended: true }, review: null, page: "film", show: "v1", steps: [{ name: "cut" }] });
  });

  it("says that the run goes back to the step before the review when the workflow names none", async () => {
    const { db, done, subject } = setup();
    done("draft", { ok: true, value: "v1" });
    done("layout", { ok: true, value: "v1" });
    holdAtReview(db, { runId: "r1", gateId: "look" });
    expect(await subject()).toMatchObject({ show: null, review: { name: "look", steps: ["draft", "layout"], sendsBackTo: "layout" } });
  });

  it("is of the review that is asked for, where the run waits for several", async () => {
    const { db, start, record, subject, now } = setup();
    for (const name of ["cover.png", "film.mp4"]) record(name);
    const shown = (name: string) => ({ uri: `file:///elsewhere/${name}` });
    start("cover", "review", { kind: "review", name: "cover", show: shown("cover.png"), page: "poster" });
    start("cut", "review", { kind: "review", name: "cut", show: shown("film.mp4") });
    const cover = holdAtReview(db, { runId: "r1", gateId: "cover", at: now() });
    const cut = openReviewGate(db, { runId: "r1", factoryId: "films", gateId: "cut", reason: "Look at it", at: now() }).approvalId;

    const first = { page: "poster", show: shown("cover.png"), review: { approvalId: cover, name: "cover" }, main: [{ name: "cover.png" }] };
    expect(await subject()).toMatchObject(first);
    expect(await subject("cover")).toMatchObject(first);
    expect(await subject("cut")).toMatchObject({ page: null, show: shown("film.mp4"), review: { approvalId: cut, name: "cut" }, main: [{ name: "film.mp4" }] });
  });

  // The page would have asked for an answer to another review than the one it was opened for.
  it("holds what a review showed that no longer waits, and not one that still does", async () => {
    const { db, start, finish, subject } = setup();
    start("cover", "review", { kind: "review", name: "cover", show: "A lighthouse" });
    finish("cover", { ok: true, value: { decision: "approved" } });
    start("cut", "review", { kind: "review", name: "cut", show: "v1" });
    holdAtReview(db, { runId: "r1", gateId: "cut" });
    expect(await subject()).toMatchObject({ show: "v1", review: { name: "cut" } });
    expect(await subject("cover")).toMatchObject({ show: "A lighthouse", review: null });
    expect(await subject("gone")).toMatchObject({ show: null, review: null });
  });

  it("is nothing for a run that does not exist", async () => {
    expect(await run(setup().reviews.subject("r9"))).toBeUndefined();
  });
});

describe("the files of a run", () => {
  it("are what its steps returned and published, each with its step and measurements", async () => {
    const { start, finish, measure, record, subject } = setup();
    start("clips");
    measure("a.mp4", "clips", { width: 1080, height: 1920, durationSeconds: 4.5 });
    measure("b.mp4", "clips");
    finish("clips", { ok: true, value: 2 }, { file: "b.mp4" });
    record("sketch.png", undefined, "attachment");
    record("result.json");
    const { files } = await subject();
    expect(files).toEqual([
      { name: "a.mp4", url: "/v1/artifacts/r1/a.mp4", mimeType: "video/mp4", bytes: 10, step: "clips", width: 1080, height: 1920, seconds: 4.5 },
      { name: "b.mp4", url: "/v1/artifacts/r1/b.mp4", mimeType: "video/mp4", bytes: 10, step: "clips", width: null, height: null, seconds: null },
      { name: "result.json", url: "/v1/artifacts/r1/result.json", mimeType: "application/json", bytes: 10, step: null, width: null, height: null, seconds: null },
    ]);
  });

  // Every file a step publishes is on record, also a picture it does not return.
  it("leaves out what a step made before the run was sent back past it", async () => {
    const { db, start, finish, record, measure, subject } = setup();
    const render = (slides: ReadonlyArray<string>, file: string) => {
      start("slides");
      for (const slide of slides) {
        record(slide);
        measure(slide, "slides");
      }
      finish("slides", { ok: true, value: "done" }, { file });
    };
    render(["old-1.png", "old-2.png"], "old.json");
    const approvalId = holdAtReview(db, { runId: "r1", gateId: "look" });
    await run(makeDurableWorkflow(db).resolveApprovalGate(approvalId, { decision: "rewind", reviewer: "ann", note: "Again" }));
    expect(names((await subject()).files)).toEqual([]);
    render(["new-1.png", "new-2.png"], "new.json");
    const { files, main } = await subject();
    expect(names(files)).toEqual(["new-1.png", "new-2.png", "new.json"]);
    expect(names(main)).toEqual(["new-1.png", "new-2.png"]);
  });

  it("leaves out what a step made before it had to start again, but not what it still names", async () => {
    const { db, start, finish, measure, subject, now } = setup();
    start("clips");
    measure("1.mp4", "clips");
    measure("2-cut-off.mp4", "clips");
    const entry = findEntry(db, "r1", "clips");
    if (entry) restartEntry(db, entry, { attempt: 2, workerId: "w2", at: now() });
    measure("2.mp4", "clips");
    expect(names((await subject()).files)).toEqual(["2.mp4"]);
    finish("clips", { ok: true, value: [{ uri: "file:///media/r1/attempt-1/1.mp4" }, { uri: "file:///media/r1/attempt-2/2.mp4" }] });
    expect(names((await subject()).files)).toEqual(["1.mp4", "2.mp4"]);
  });
});

describe("what to look at first", () => {
  it("is the run's final file, when that is a film, a picture or a sound", async () => {
    const { raw, record, measure, subject } = setup();
    measure("cover.png");
    record("cover.png");
    record("film.mp4");
    record("newer.mp4");
    raw.prepare(`UPDATE factory_runs SET final_artifact_uri = 'r2://media/runs/r1/attempt-1/film.mp4' WHERE id = 'r1'`).run();
    expect(names((await subject()).main)).toEqual(["film.mp4"]);
    raw.prepare(`UPDATE factory_runs SET final_artifact_uri = 'file:///media/r1/attempt-1/post.json' WHERE id = 'r1'`).run();
    expect(names((await subject()).main)).toEqual(["newer.mp4"]);
  });

  it("is the newest film, else the newest sound, else every picture in order", async () => {
    const { measure, subject } = setup();
    expect((await subject()).main).toEqual([]);
    measure("1.png");
    measure("2.png");
    expect(names((await subject()).main)).toEqual(["1.png", "2.png"]);
    measure("voice.mp3");
    measure("cover.png");
    expect(names((await subject()).main)).toEqual(["voice.mp3"]);
    measure("a.mp4");
    measure("b.mp4");
    measure("poster.png");
    expect(names((await subject()).main)).toEqual(["b.mp4"]);
  });

  it("is what the review shows, when it names files", async () => {
    const { db, start, record, subject } = setup();
    for (const name of ["a.mp4", "b.mp4", "c.mp4"]) record(name);
    const file = (name: string) => ({ uri: `file:///elsewhere/r1/attempt-1/${name}`, sha256: "s", mimeType: "video/mp4", bytes: 1 });
    start("look", "review", { kind: "review", name: "look", show: { before: file("b.mp4"), after: [file("a.mp4"), { uri: "file:///gone.mp4" }] } });
    holdAtReview(db, { runId: "r1", gateId: "look" });
    expect(names((await subject()).main)).toEqual(["b.mp4", "a.mp4"]);
  });
});

describe("what is said about a run outside a review", () => {
  const said = { runId: "r1", factoryId: "films", reviewer: "ann" } as const;
  const setupSaid = () => {
    const { raw, db, reviews, done } = setup();
    const list = async () => (await run(makeAnnotations(db).list({ runId: "r1" }, { limit: 10 }))).annotations;
    return { raw, db, reviews, done, list };
  };

  // @spec INV-DUR-031
  it("judges a run that has ended, beside what the judge thought of it", async () => {
    const { raw, reviews, list } = setupSaid();
    raw.prepare(`UPDATE factory_runs SET status = 'passed' WHERE id = 'r1'`).run();
    await run(reviews.annotate({ ...said, verdict: "bad", note: "The hands", tags: ["hands"], data: { likeness: 2 } }));
    expect(await list()).toMatchObject([{ verdict: "bad", note: "The hands", tags: ["hands"], data: { likeness: 2 }, review: null, judgePassed: true }]);
    expect(runState(raw, "r1")).toMatchObject({ status: "passed", human_verdict: "bad" });
  });

  // @spec INV-DUR-031
  it("is a remark at any time, which judges nothing", async () => {
    const { raw, db, reviews, done, list } = setupSaid();
    await run(reviews.annotate({ ...said, verdict: "note", note: "Slow today" }));
    done("cut", { ok: true, value: "v1" });
    holdAtReview(db, { runId: "r1", gateId: "look" });
    await run(reviews.annotate({ ...said, verdict: "note", data: { likeness: 4 } }));
    expect(await list()).toMatchObject([{ verdict: "note", review: "look", data: { likeness: 4 } }, { verdict: "note", review: null, note: "Slow today" }]);
    expect(runState(raw, "r1")).toMatchObject({ status: "waiting-human-review", human_verdict: null });
  });

  // @spec INV-DUR-031
  it("is no verdict on a run that is still under way: its review is answered instead", async () => {
    const { raw, db, reviews, list } = setupSaid();
    expect(await failureCode(reviews.annotate({ ...said, verdict: "good" }))).toBe("conflict");
    const approvalId = holdAtReview(db, { runId: "r1", gateId: "look" });
    const refused = await run(reviews.annotate({ ...said, verdict: "good" }).pipe(Effect.flip));
    expect(refused.code).toBe("conflict");
    expect(refused.message).toContain(approvalId);
    expect(await list()).toEqual([]);
    expect(runState(raw, "r1")).toMatchObject({ status: "waiting-human-review", human_verdict: null });
  });

  // @spec INV-DUR-031
  it("is a verdict in every status a run can end in, and only a remark in every other", async () => {
    for (const status of RUN_STATUSES) {
      const { raw, reviews, list } = setupSaid();
      raw.prepare(`UPDATE factory_runs SET status = ? WHERE id = 'r1'`).run(status);
      const ended = ["passed", "failed", "rejected", "cancelled", "terminated", "timed_out"].includes(status);
      expect(await failureCode(reviews.annotate({ ...said, verdict: "good" })), status).toBe(ended ? "succeeded" : "conflict");
      expect(runState(raw, "r1"), status).toMatchObject({ status, human_verdict: ended ? "good" : null });
      await run(reviews.annotate({ ...said, verdict: "note", note: "Slow" }));
      expect((await list()).map(({ verdict }) => verdict).sort(), status).toEqual(ended ? ["good", "note"] : ["note"]);
      expect(runState(raw, "r1").status).toBe(status);
    }
  });

  it("belongs to a run of the factory it names", async () => {
    const { reviews, list } = setupSaid();
    expect(await failureCode(reviews.annotate({ ...said, runId: "r9", verdict: "note" }))).toBe("not_found");
    expect(await failureCode(reviews.annotate({ ...said, factoryId: "articles", verdict: "note" }))).toBe("bad_request");
    expect(await list()).toEqual([]);
  });
});
