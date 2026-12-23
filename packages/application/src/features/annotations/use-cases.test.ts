import { Effect, Schema } from "effect";
import { measureArms } from "@domains/bandit-arms";
import { expect, it } from "vitest";
import { ReviewSubjectSchema } from "@factorify/sdk/protocol";
import { later, t, useWorkflowTest } from "../../workflows/run-workflow/testing";
import { execute, failureCode } from "../../platform/testing";

useWorkflowTest();

const Said = Schema.Struct({
  annotations: Schema.Array(Schema.Struct({ id: Schema.String, runId: Schema.String, factoryId: Schema.String, verdict: Schema.String, data: Schema.JsonObject })),
  total: Schema.Number,
  hasMore: Schema.Boolean,
  nextCursor: Schema.NullOr(Schema.String),
  alignment: Schema.Struct({ totalPairs: Schema.Number, agreementRate: Schema.Number }),
});
/** What a caller gets from GET /v1/annotations. */
const listed = (query: object = {}) =>
  execute(t.deps, "annotations.list", query).pipe(Effect.flatMap(({ output }) => Schema.decodeUnknownEffect(Said)(output)));
const runsIn = (query: object = {}) => listed(query).pipe(Effect.map(({ annotations }) => annotations.map(({ runId }) => runId)));

const annotate = (input: object) => execute(t.deps, "annotations.create", { reviewer: "bob", ...input });
/** Work that is written, scored and waits for a person. */
const waiting = Effect.fnUntraced(function* (runId: string, factoryId: string, score: number) {
  const attempt = yield* t.begin(runId, factoryId);
  yield* attempt.judge("judge", score);
  yield* attempt.ask({ kind: "review", name: "look", rewindTo: "write" });
  yield* attempt.waitFor("look");
});
const answer = (runId: string, input: object) =>
  t.gate(runId, "look").pipe(Effect.flatMap((approvalId) => execute(t.deps, "approvals.resolve", { approvalId, reviewer: "ann", ...input })));

it("keeps what everyone says about every factory's runs in one list, each with the fields of its own page", () => Effect.runPromise(Effect.gen(function* () {
  yield* waiting("film", "fac", 90);
  yield* answer("film", { decision: "approved", tags: ["great-hook"], data: { likeness: 8 } });
  yield* (yield* t.take("film")).finish();
  later(1000);
  yield* waiting("article", "auto", 85);
  yield* answer("article", { decision: "rewind", note: "Check the 2nd figure", data: { sources: "two missing" } });
  later(1000);
  yield* annotate({ runId: "film", factoryId: "fac", verdict: "note", note: "Use this one in the reel" });

  const all = yield* listed();
  expect(all.annotations.map(({ runId, factoryId, verdict, data }) => [runId, factoryId, verdict, data])).toEqual([
    ["film", "fac", "note", {}],
    ["article", "auto", "rewind", { sources: "two missing" }],
    ["film", "fac", "good", { likeness: 8 }],
  ]);
  // The judge passed both films; people agreed about one. A note agrees with nobody.
  expect(all).toMatchObject({ total: 3, hasMore: false, nextCursor: null, alignment: { totalPairs: 2, agreementRate: 0.5 } });

  expect(yield* runsIn({ factoryId: "fac" })).toEqual(["film", "film"]);
  expect(yield* runsIn({ runId: "article" })).toEqual(["article"]);
  expect(yield* runsIn({ verdict: "good" })).toEqual(["film"]);
  expect(yield* runsIn({ tag: "great-hook" })).toEqual(["film"]);
  expect(yield* runsIn({ reviewer: "bob" })).toEqual(["film"]);
  expect(yield* runsIn({ review: "look" })).toEqual(["article", "film"]);
  expect(yield* runsIn({ search: "missing" })).toEqual(["article"]);
  expect((yield* listed({ factoryId: "auto" })).alignment).toMatchObject({ totalPairs: 1, agreementRate: 0 });
})));

it("goes through a long list a page at a time", () => Effect.runPromise(Effect.gen(function* () {
  yield* t.push("r1");
  for (const note of ["one", "two", "three"]) yield* annotate({ runId: "r1", factoryId: "fac", verdict: "note", note });
  const first = yield* listed({ limit: "2" });
  expect(first).toMatchObject({ total: 3, hasMore: true });
  const rest = yield* listed({ limit: "2", cursor: first.nextCursor });
  expect(rest).toMatchObject({ total: 3, hasMore: false, nextCursor: null });
  expect(new Set([...first.annotations, ...rest.annotations].map(({ id }) => id)).size).toBe(3);
  expect(yield* failureCode(listed({ cursor: "nonsense" }).pipe(Effect.catchTag("SchemaError", Effect.die)))).toBe("bad_request");
})));

it("takes a verdict on work that is done, and only a note before that", () => Effect.runPromise(Effect.gen(function* () {
  yield* waiting("r1", "fac", 90);
  const verdict = { runId: "r1", factoryId: "fac", verdict: "bad" };
  expect(yield* failureCode(annotate(verdict))).toBe("conflict");
  expect((yield* annotate({ ...verdict, verdict: "note" })).httpStatus).toBe(201);
  yield* answer("r1", { decision: "approved" });
  yield* (yield* t.take("r1")).finish();
  yield* annotate(verdict);
  expect(yield* runsIn({ verdict: "bad" })).toEqual(["r1"]);
  expect(yield* failureCode(annotate({ ...verdict, runId: "nobody" }))).toBe("not_found");
  expect(yield* failureCode(annotate({ ...verdict, factoryId: "auto" }))).toBe("bad_request");
  expect(yield* failureCode(annotate({ ...verdict, data: { drawing: "x".repeat(70_000) } }))).toBe("bad_request");
})));

it("gives a review page the run, what was said about it and the factory's settings in one answer", () => Effect.runPromise(Effect.gen(function* () {
  yield* t.push("r1", "fac", { topic: "Rivers" });
  const attempt = yield* t.take("r1");
  yield* attempt.step("write", { text: "Rivers run" });
  yield* attempt.judge("judge", 72);
  yield* attempt.ask({ kind: "review", name: "look", rewindTo: "write", show: { text: "Rivers run" }, page: "side-by-side" });
  yield* attempt.waitFor("look");
  yield* annotate({ runId: "r1", factoryId: "fac", verdict: "note", note: "Reads well", data: { likeness: 7 } });
  yield* execute(t.deps, "factories.saveReviewSettings", { factoryId: "fac", quickTags: ["dull"], autoPlay: false, autoAdvance: true });

  const { output } = yield* execute(t.deps, "runs.review", { runId: "r1" });
  const subject = yield* Schema.decodeUnknownEffect(ReviewSubjectSchema)(output);
  expect(subject).toMatchObject({
    run: { id: "r1", factoryId: "fac", ended: false, input: { topic: "Rivers" }, score: 72 },
    page: "side-by-side",
    show: { text: "Rivers run" },
    review: { approvalId: yield* t.gate("r1", "look"), name: "look", steps: ["write"], sendsBackTo: "write" },
    steps: [{ name: "write", value: { text: "Rivers run" } }, { name: "judge", score: 72 }],
    annotations: [{ runId: "r1", verdict: "note", note: "Reads well", data: { likeness: 7 }, review: "look" }],
    settings: { mode: "single", quickTags: ["dull"], autoPlay: false, autoAdvance: true },
    compareWith: null,
    stillMaking: 0,
  });
  expect(yield* failureCode(execute(t.deps, "runs.review", { runId: "nobody" }))).toBe("not_found");
})));

it("gives a review page the one review it was opened for, where a run waits for several", () => Effect.runPromise(Effect.gen(function* () {
  const attempt = yield* t.begin("r1", "fac");
  yield* attempt.ask({ kind: "review", name: "cover", show: "A lighthouse" });
  yield* attempt.ask({ kind: "review", name: "cut", show: "Boats at night" });
  yield* attempt.waitFor("cover", "cut");
  const opened = (input: object) =>
    execute(t.deps, "runs.review", { runId: "r1", ...input }).pipe(Effect.flatMap(({ output }) => Schema.decodeUnknownEffect(ReviewSubjectSchema)(output)));
  expect(yield* opened({})).toMatchObject({ show: "A lighthouse", review: { name: "cover" } });
  expect(yield* opened({ entry: "cut" })).toMatchObject({ show: "Boats at night", review: { approvalId: yield* t.gate("r1", "cut"), name: "cut" } });
})));

it("changes a factory's review settings, puts them back, and tells who watches", () => Effect.runPromise(Effect.gen(function* () {
  const changed = { mode: "blind-comparison", quickTags: ["hands"], autoPlay: false, autoAdvance: false };
  const read = () => execute(t.deps, "factories.getReviewSettings", { factoryId: "fac" }).pipe(Effect.map(({ output }) => output));
  const before = yield* read();
  yield* execute(t.deps, "factories.saveReviewSettings", { factoryId: "fac", ...changed });
  expect(yield* read()).toEqual({ factoryId: "fac", settings: changed });
  yield* execute(t.deps, "factories.resetReviewSettings", { factoryId: "fac" });
  expect(yield* read()).toEqual(before);
  const audit = t.db.raw.prepare(`SELECT action FROM audit_log WHERE resource_id = 'fac' ORDER BY rowid`).all();
  expect(audit.map(({ action }) => action)).toEqual(["review-settings.updated", "review-settings.reset"]);
})));

// @spec INV-WF-027
it("a judge that found a hard blocker did not pass the run, whatever its score", () => Effect.runPromise(Effect.gen(function* () {
  yield* t.push("blocked");
  const attempt = yield* t.take("blocked");
  yield* attempt.judge("judge", 90, 1);
  expect(yield* attempt.finish()).toBe("failed");
  yield* annotate({ runId: "blocked", factoryId: "fac", verdict: "bad" });

  const { annotations } = yield* t.deps.annotations.list({ runId: "blocked" }, { limit: 5 });
  expect(annotations).toMatchObject([{ judgePassed: false }]);
  expect(yield* t.deps.runList.page({ onlyDisagreements: true, limit: 50 })).toMatchObject({ runs: [] });
  expect(measureArms(t.db.orm, "fac", 80)).toMatchObject([{ armId: "arm-1", humanAgreement0to1: 1 }]);
})));
