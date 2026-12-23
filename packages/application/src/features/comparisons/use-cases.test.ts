import { Effect, Schema } from "effect";
import { expect, it } from "vitest";
import { ComparisonSchema, ReviewSubjectSchema } from "@factorify/sdk/protocol";
import { t, useWorkflowTest } from "../../workflows/run-workflow/testing";
import { execute, failureCode } from "../../platform/testing";

useWorkflowTest();

/** A result of the title "Rivers" that waits for a person, made with an arm. "arm-1" is one of the factory's, "arm-2" has no settings. */
const waiting = Effect.fnUntraced(function* (runId: string, armId: string) {
  yield* t.deps.queueAndon.pushBatch("default", { factoryId: "fac", armId, items: [{ runId, title: "Rivers", payloadJson: '{"topic":"rivers"}' }] });
  const attempt = yield* t.take(runId);
  yield* attempt.step("write", { text: "Rivers run" });
  yield* attempt.ask({ kind: "review", name: "look", rewindTo: "write" });
  yield* attempt.waitFor("look");
});

const Opened = Schema.Struct({ comparisonId: Schema.String, created: Schema.Boolean });
const open = (runId: string, withRunId: string) =>
  execute(t.deps, "comparisons.open", { runId, withRunId }).pipe(Effect.map(({ output, httpStatus }) => ({ httpStatus, ...Schema.decodeUnknownSync(Opened)(output) })));
const read = (comparisonId: string) =>
  execute(t.deps, "comparisons.get", { comparisonId }).pipe(Effect.map(({ output }) => Schema.decodeUnknownSync(ComparisonSchema)(output)));
const answer = (comparisonId: string, input: object) => execute(t.deps, "comparisons.answer", { comparisonId, reviewer: "ann", ...input });
const review = (runId: string) =>
  execute(t.deps, "runs.review", { runId }).pipe(Effect.map(({ output }) => Schema.decodeUnknownSync(ReviewSubjectSchema)(output)));

it("puts two results of a title side by side, and keeps the answer in the list of everything that was said", () => Effect.runPromise(Effect.gen(function* () {
  yield* t.deps.reviewSettings.save("fac", { mode: "blind-comparison", quickTags: ["dull"], autoPlay: true, autoAdvance: true });
  yield* waiting("r1", "arm-1");
  yield* waiting("r2", "arm-2");
  expect(yield* review("r1")).toMatchObject({ compareWith: "r2", stillMaking: 0, settings: { mode: "blind-comparison" } });

  const { comparisonId, ...opened } = yield* open("r1", "r2");
  expect(opened).toEqual({ created: true, httpStatus: 201 });
  expect(yield* open("r2", "r1")).toEqual({ comparisonId, created: false, httpStatus: 200 });
  const shown = yield* read(comparisonId);
  expect(shown).toMatchObject({ factoryId: "fac", title: "Rivers", input: { topic: "rivers" }, a: { show: { text: "Rivers run" } }, b: { show: { text: "Rivers run" } }, settings: { quickTags: ["dull"] }, outcome: null });

  const { output } = yield* answer(comparisonId, { better: "a", a: { note: "Better opening", data: { likeness: 8 } }, b: { tags: ["dull"] } });
  const { comparison: { outcome } } = yield* Schema.decodeUnknownEffect(Schema.Struct({ comparison: ComparisonSchema }))(output);
  expect(outcome).toMatchObject({ better: "a", reviewer: "ann", toJudge: 0, differences: [{ name: "settings.tone" }] });
  expect((yield* read(comparisonId)).outcome).toEqual(outcome);
  const [a = "", b = ""] = [outcome?.a.id, outcome?.b.id];
  expect([a, b].sort()).toEqual(["r1", "r2"]);

  const said = yield* execute(t.deps, "annotations.list", { factoryId: "fac" });
  expect(said.output).toMatchObject({ total: 2, alignment: { totalPairs: 0 } });
  const of = (runId: string) => execute(t.deps, "annotations.list", { runId }).pipe(Effect.map((listed) => listed.output));
  expect(yield* of(a)).toMatchObject({ annotations: [{ verdict: "better", note: "Better opening", data: { likeness: 8 }, comparison: comparisonId, review: "look" }] });
  expect(yield* of(b)).toMatchObject({ annotations: [{ verdict: "worse", note: null, tags: ["dull"], comparison: comparisonId }] });
  // Everyone who follows a run hears of it, as they do of any other annotation.
  expect(t.eventsOf(a, "annotation_recorded")).toMatchObject([{ verdict: "better", tagCount: 0 }]);
  expect(t.eventsOf(b, "annotation_recorded")).toMatchObject([{ verdict: "worse", tagCount: 1 }]);
  const audit = t.db.raw.prepare(`SELECT action, resource_id FROM audit_log WHERE action = 'annotation.created' ORDER BY rowid`).all();
  expect(audit.map((row) => row["resource_id"])).toEqual([a, b]);

  expect(yield* failureCode(answer(comparisonId, { better: "b" }))).toBe("conflict");
  expect(yield* review("r1")).toMatchObject({ compareWith: null, annotations: [{ comparison: comparisonId }] });
})));

it("counts how often one arm's results were preferred over another's", () => Effect.runPromise(Effect.gen(function* () {
  yield* waiting("r1", "arm-1");
  yield* waiting("r2", "arm-2");
  const { comparisonId } = yield* open("r1", "r2");
  const counted = (query: object) => execute(t.deps, "comparisons.tally", query).pipe(Effect.map(({ output }) => output));
  expect(yield* counted({})).toEqual({ contests: [] });
  yield* answer(comparisonId, { better: "same" });
  expect(yield* counted({ factoryId: "fac" })).toEqual({ contests: [{ factoryId: "fac", by: "arm", one: "arm-1", other: "arm-2", oneBetter: 0, otherBetter: 0, same: 1, chance: 1 }] });
  expect(yield* counted({ factoryId: "auto" })).toEqual({ contests: [] });
})));

it("refuses what cannot be compared, and an answer that says nothing", () => Effect.runPromise(Effect.gen(function* () {
  yield* waiting("r1", "arm-1");
  expect(yield* failureCode(open("r1", "r1"))).toBe("bad_request");
  expect(yield* failureCode(open("r1", "nobody"))).toBe("not_found");
  expect(yield* failureCode(read("cmp_none"))).toBe("not_found");
  expect(yield* failureCode(answer("cmp_none", { better: "a" }))).toBe("not_found");
  expect(yield* failureCode(answer("cmp_none", { better: "left" }))).toBe("bad_request");
})));
