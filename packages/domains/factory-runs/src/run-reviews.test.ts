import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { makeAnnotations } from "@domains/annotations";
import { inTransaction } from "@factorify/runtime";
import type { EntryKind, EntryOutcome, ReviewFile, Wait } from "@factorify/sdk/protocol";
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
  const subject = (entry?: string) => Effect.gen(function* () {
    const found = yield* reviews.subject("r1", entry);
    if (!found) throw new Error("There is no such run");
    return found;
  });
  return { raw, db, reviews, start, finish, done, record, measure, subject, now };
};

const mimeOf = (name: string): string => (name.endsWith(".mp4") ? "video/mp4" : name.endsWith(".mp3") ? "audio/mpeg" : name.endsWith(".png") ? "image/png" : "application/json");
const names = (files: ReadonlyArray<ReviewFile>) => files.map(({ name }) => name);

describe("what a person is shown of a run", () => {
  it.effect("is what it was asked for, what it has made, and the review that waits", () => Effect.gen(function* () {
    const { raw, db, start, finish, done, subject } = setup();
    raw.prepare(`UPDATE factory_runs SET manifest_json = ?, arm_id = 'warm' WHERE id = 'r1'`).run(JSON.stringify({ payload: { topic: "tea" }, workflow: { name: "film", version: 1 } }));
    const surface = { html: "<h1>Is it warm?</h1>", css: "h1 { animation: rise 1s }" };
    done("script", { ok: true, value: { value: { lines: ["Hi"] }, thread: { instanceId: "claude", model: "opus", sessionId: "s1", turn: 1 } } });
    done("script##job", { ok: true, value: "a note of the step" });
    start("check", "eval");
    const criteria = [{ id: "hands", score: 60, passed: false, evidence: "Six fingers" }];
    finish("check", { ok: true, value: { score: 60, blockers: 1, criteria } }, { score: 60, blockers: 1 });
    start("rest", "timer", { kind: "timer", name: "rest", durationMs: 1 });
    finish("rest", { ok: true, value: null });
    start("optional");
    finish("optional", { ok: false, error: { signature: "no_model", message: "Not today" } });
    start("cut", "review", { kind: "review", name: "cut", rewindTo: "script", show: { ask: "Is it warm?" }, page: "film", surface });
    const approvalId = holdAtReview(db, { runId: "r1", gateId: "cut", factoryId: "films" });

    expect(yield* subject()).toEqual({
      run: { id: "r1", factoryId: "films", title: "Run", status: "waiting-human-review", ended: false, armId: "warm", input: { topic: "tea" }, score: 91, createdAt: "2026-12-21T00:00:00.000Z" },
      page: "film",
      show: { ask: "Is it warm?" },
      surface,
      review: { approvalId, name: "cut", steps: ["script", "optional"], sendsBackTo: "script" },
      steps: [
        { name: "script", kind: "step", value: { lines: ["Hi"] }, error: null, score: null, blockers: null, criteria: [] },
        { name: "check", kind: "eval", value: { score: 60, blockers: 1, criteria }, error: null, score: 60, blockers: 1, criteria },
        { name: "optional", kind: "step", value: null, error: { signature: "no_model", message: "Not today" }, score: null, blockers: null, criteria: [] },
      ],
      files: [],
      main: [],
    });
  }));

  it.effect("holds the review a run ended with, and no way back once it has ended", () => Effect.gen(function* () {
    const { raw, db, start, done, subject } = setup();
    done("cut", { ok: true, value: "v1" });
    start("look", "review", { kind: "review", name: "look", show: "v1", page: "film" });
    yield* makeDurableWorkflow(db).resolveApprovalGate(holdAtReview(db, { runId: "r1", gateId: "look" }), { decision: "approved", reviewer: "ann" });
    raw.prepare(`UPDATE factory_runs SET status = 'passed' WHERE id = 'r1'`).run();
    expect(yield* subject()).toMatchObject({ run: { status: "passed", ended: true }, review: null, page: "film", show: "v1", surface: null, steps: [{ name: "cut" }] });
  }));

  it.effect("says that the run goes back to the step before the review when the workflow names none", () => Effect.gen(function* () {
    const { db, done, subject } = setup();
    done("draft", { ok: true, value: "v1" });
    done("layout", { ok: true, value: "v1" });
    holdAtReview(db, { runId: "r1", gateId: "look" });
    expect(yield* subject()).toMatchObject({ show: null, review: { name: "look", steps: ["draft", "layout"], sendsBackTo: "layout" } });
  }));

  it.effect("is of the review that is asked for, where the run waits for several", () => Effect.gen(function* () {
    const { db, start, record, subject, now } = setup();
    for (const name of ["cover.png", "film.mp4"]) record(name);
    const shown = (name: string) => ({ uri: `file:///elsewhere/${name}` });
    start("cover", "review", { kind: "review", name: "cover", show: shown("cover.png"), page: "poster" });
    start("cut", "review", { kind: "review", name: "cut", show: shown("film.mp4") });
    const cover = holdAtReview(db, { runId: "r1", gateId: "cover", at: now() });
    const cut = openReviewGate(db, { runId: "r1", factoryId: "films", gateId: "cut", reason: "Look at it", at: now() }).approvalId;

    const first = { page: "poster", show: shown("cover.png"), review: { approvalId: cover, name: "cover" }, main: [{ name: "cover.png" }] };
    expect(yield* subject()).toMatchObject(first);
    expect(yield* subject("cover")).toMatchObject(first);
    expect(yield* subject("cut")).toMatchObject({ page: null, show: shown("film.mp4"), review: { approvalId: cut, name: "cut" }, main: [{ name: "film.mp4" }] });
  }));

  // The page would have asked for an answer to another review than the one it was opened for.
  it.effect("holds what a review showed that no longer waits, and not one that still does", () => Effect.gen(function* () {
    const { db, start, finish, subject } = setup();
    start("cover", "review", { kind: "review", name: "cover", show: "A lighthouse" });
    finish("cover", { ok: true, value: { decision: "approved" } });
    start("cut", "review", { kind: "review", name: "cut", show: "v1" });
    holdAtReview(db, { runId: "r1", gateId: "cut" });
    expect(yield* subject()).toMatchObject({ show: "v1", review: { name: "cut" } });
    expect(yield* subject("cover")).toMatchObject({ show: "A lighthouse", review: null });
    expect(yield* subject("gone")).toMatchObject({ show: null, review: null });
  }));

  it.effect("is nothing for a run that does not exist", () => Effect.gen(function* () {
    expect(yield* setup().reviews.subject("r9")).toBeUndefined();
  }));
});

describe("the files of a run", () => {
  it.effect("are what its steps returned and published, each with its step and measurements", () => Effect.gen(function* () {
    const { start, finish, measure, record, subject } = setup();
    start("clips");
    measure("a.mp4", "clips", { width: 1080, height: 1920, durationSeconds: 4.5 });
    measure("b.mp4", "clips");
    finish("clips", { ok: true, value: 2 }, { file: "b.mp4" });
    record("sketch.png", undefined, "attachment");
    record("result.json");
    const { files } = yield* subject();
    expect(files).toEqual([
      { name: "a.mp4", url: "/v1/artifacts/r1/a.mp4", mimeType: "video/mp4", bytes: 10, step: "clips", width: 1080, height: 1920, seconds: 4.5 },
      { name: "b.mp4", url: "/v1/artifacts/r1/b.mp4", mimeType: "video/mp4", bytes: 10, step: "clips", width: null, height: null, seconds: null },
      { name: "result.json", url: "/v1/artifacts/r1/result.json", mimeType: "application/json", bytes: 10, step: null, width: null, height: null, seconds: null },
    ]);
  }));

  // Every file a step publishes is on record, also a picture it does not return.
  it.effect("leaves out what a step made before the run was sent back past it", () => Effect.gen(function* () {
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
    yield* makeDurableWorkflow(db).resolveApprovalGate(approvalId, { decision: "rewind", reviewer: "ann", note: "Again" });
    expect(names((yield* subject()).files)).toEqual([]);
    render(["new-1.png", "new-2.png"], "new.json");
    const { files, main } = yield* subject();
    expect(names(files)).toEqual(["new-1.png", "new-2.png", "new.json"]);
    expect(names(main)).toEqual(["new-1.png", "new-2.png"]);
  }));

  it.effect("leaves out what a step made before it had to start again, but not what it still names", () => Effect.gen(function* () {
    const { db, start, finish, measure, subject, now } = setup();
    start("clips");
    measure("1.mp4", "clips");
    measure("2-cut-off.mp4", "clips");
    const entry = findEntry(db, "r1", "clips");
    if (entry) restartEntry(db, entry, { attempt: 2, workerId: "w2", at: now() });
    measure("2.mp4", "clips");
    expect(names((yield* subject()).files)).toEqual(["2.mp4"]);
    finish("clips", { ok: true, value: [{ uri: "file:///media/r1/attempt-1/1.mp4" }, { uri: "file:///media/r1/attempt-2/2.mp4" }] });
    expect(names((yield* subject()).files)).toEqual(["1.mp4", "2.mp4"]);
  }));
});

describe("what to look at first", () => {
  it.effect("is the run's final file, when that is a film, a picture or a sound", () => Effect.gen(function* () {
    const { raw, record, measure, subject } = setup();
    measure("cover.png");
    record("cover.png");
    record("film.mp4");
    record("newer.mp4");
    raw.prepare(`UPDATE factory_runs SET final_artifact_uri = 'r2://media/runs/r1/attempt-1/film.mp4' WHERE id = 'r1'`).run();
    expect(names((yield* subject()).main)).toEqual(["film.mp4"]);
    raw.prepare(`UPDATE factory_runs SET final_artifact_uri = 'file:///media/r1/attempt-1/post.json' WHERE id = 'r1'`).run();
    expect(names((yield* subject()).main)).toEqual(["newer.mp4"]);
  }));

  it.effect("is the newest film, else the newest sound, else every picture in order", () => Effect.gen(function* () {
    const { measure, subject } = setup();
    expect((yield* subject()).main).toEqual([]);
    measure("1.png");
    measure("2.png");
    expect(names((yield* subject()).main)).toEqual(["1.png", "2.png"]);
    measure("voice.mp3");
    measure("cover.png");
    expect(names((yield* subject()).main)).toEqual(["voice.mp3"]);
    measure("a.mp4");
    measure("b.mp4");
    measure("poster.png");
    expect(names((yield* subject()).main)).toEqual(["b.mp4"]);
  }));

  it.effect("is what the review shows, when it names files", () => Effect.gen(function* () {
    const { db, start, record, subject } = setup();
    for (const name of ["a.mp4", "b.mp4", "c.mp4"]) record(name);
    const file = (name: string) => ({ uri: `file:///elsewhere/r1/attempt-1/${name}`, sha256: "s", mimeType: "video/mp4", bytes: 1 });
    start("look", "review", { kind: "review", name: "look", show: { before: file("b.mp4"), after: [file("a.mp4"), { uri: "file:///gone.mp4" }] } });
    holdAtReview(db, { runId: "r1", gateId: "look" });
    expect(names((yield* subject()).main)).toEqual(["b.mp4", "a.mp4"]);
  }));
});

describe("what is said about a run outside a review", () => {
  const said = { runId: "r1", factoryId: "films", reviewer: "ann" } as const;
  const setupSaid = () => {
    const { raw, db, reviews, done, record } = setup();
    const list = () => Effect.map(makeAnnotations(db).list({ runId: "r1" }, { limit: 10 }), ({ annotations }) => annotations);
    return { raw, db, reviews, done, record, list };
  };

  // @spec INV-DUR-031
  it.effect("judges a run that has ended, beside what the judge thought of it", () => Effect.gen(function* () {
    const { raw, reviews, list } = setupSaid();
    raw.prepare(`UPDATE factory_runs SET status = 'passed' WHERE id = 'r1'`).run();
    yield* reviews.annotate({ ...said, verdict: "bad", note: "The hands", tags: ["hands"], data: { likeness: 2 } });
    expect(yield* list()).toMatchObject([{ verdict: "bad", note: "The hands", tags: ["hands"], data: { likeness: 2 }, review: null, judgePassed: true }]);
    expect(runState(raw, "r1")).toMatchObject({ status: "passed", human_verdict: "bad" });
  }));

  // @spec INV-DUR-031
  it.effect("is a remark at any time, which judges nothing", () => Effect.gen(function* () {
    const { raw, db, reviews, done, list } = setupSaid();
    yield* reviews.annotate({ ...said, verdict: "note", note: "Slow today" });
    done("cut", { ok: true, value: "v1" });
    holdAtReview(db, { runId: "r1", gateId: "look" });
    yield* reviews.annotate({ ...said, verdict: "note", data: { likeness: 4 } });
    expect(yield* list()).toMatchObject([{ verdict: "note", review: "look", data: { likeness: 4 } }, { verdict: "note", review: null, note: "Slow today" }]);
    expect(runState(raw, "r1")).toMatchObject({ status: "waiting-human-review", human_verdict: null });
  }));

  // @spec INV-DUR-031
  it.effect("is no verdict on a run that is still under way: its review is answered instead", () => Effect.gen(function* () {
    const { raw, db, reviews, list } = setupSaid();
    expect(yield* failureCode(reviews.annotate({ ...said, verdict: "good" }))).toBe("conflict");
    const approvalId = holdAtReview(db, { runId: "r1", gateId: "look" });
    const refused = yield* reviews.annotate({ ...said, verdict: "good" }).pipe(Effect.flip);
    expect(refused.code).toBe("conflict");
    expect(refused.message).toContain(approvalId);
    expect(yield* list()).toEqual([]);
    expect(runState(raw, "r1")).toMatchObject({ status: "waiting-human-review", human_verdict: null });
  }));

  // @spec INV-DUR-031
  it.effect("is a verdict in every status a run can end in, and only a remark in every other", () => Effect.gen(function* () {
    for (const status of RUN_STATUSES) {
      const { raw, reviews, list } = setupSaid();
      raw.prepare(`UPDATE factory_runs SET status = ? WHERE id = 'r1'`).run(status);
      const ended = ["passed", "failed", "rejected", "cancelled", "terminated", "timed_out"].includes(status);
      expect(yield* failureCode(reviews.annotate({ ...said, verdict: "good" })), status).toBe(ended ? "succeeded" : "conflict");
      expect(runState(raw, "r1"), status).toMatchObject({ status, human_verdict: ended ? "good" : null });
      yield* reviews.annotate({ ...said, verdict: "note", note: "Slow" });
      expect((yield* list()).map(({ verdict }) => verdict).sort(), status).toEqual(ended ? ["good", "note"] : ["note"]);
      expect(runState(raw, "r1").status).toBe(status);
    }
  }));

  it.effect("holds the pictures and films it attaches, which alone are something to say", () => Effect.gen(function* () {
    const { reviews, record, list } = setupSaid();
    const { id } = record("hands.png", "file:///uploads/r1/hands.png", "attachment");
    const claimed = { artifactId: id, name: "claimed.png", mimeType: "image/png", url: "https://elsewhere.example/claimed.png", bytes: 1, sha256: "claimed" };
    yield* reviews.annotate({ ...said, verdict: "note", attachments: [claimed] });
    const kept = { artifactId: id, name: "hands.png", mimeType: "image/png", url: "/v1/artifacts/r1/hands.png", bytes: 10, sha256: "sha-hands.png" };
    expect(yield* list()).toMatchObject([{ verdict: "note", note: null, attachments: [kept] }]);

    expect(yield* failureCode(reviews.annotate({ ...said, verdict: "note", attachments: [{ ...claimed, artifactId: "art_gone" }] }))).toBe("bad_request");
    expect(yield* list()).toHaveLength(1);
  }));

  it.effect("belongs to a run of the factory it names", () => Effect.gen(function* () {
    const { reviews, list } = setupSaid();
    expect(yield* failureCode(reviews.annotate({ ...said, runId: "r9", verdict: "note" }))).toBe("not_found");
    expect(yield* failureCode(reviews.annotate({ ...said, factoryId: "articles", verdict: "note" }))).toBe("bad_request");
    expect(yield* list()).toEqual([]);
  }));
});
