import { Effect, Schema } from "effect";
import { describe, expect, expectTypeOf, it } from "vitest";
import { Agent, type Criteria, judge, type JudgeOptions, type StepHandler, workflow } from "./index";
import { verdictOf } from "./rubric";
import { type TestAgent, testWorkflow, type WorkflowTest } from "./testing";

const run = Effect.runPromise;
const Critic = Agent("critic");

const criteria = [
  { id: "true", label: "Every fact is true", weight: 3, hardBlocker: true },
  { id: "clear", label: "A newcomer can follow it", weight: 1, hardBlocker: false },
];
const result = (id: string, score: number, passed: boolean, evidence = "") => ({ id, score, passed, evidence });
const [first, second] = [result("true", 100, true, "All sourced"), result("clear", 80, true, "Short words")];
const good = [first, second];

const options = { version: 1, input: Schema.Null };
const byAgent = workflow("judged", options, () => judge("judge", { agent: Critic, prompt: "Judge the note", by: "criterion" }));

/** Judge by criterion with a rubric and a critic that answers the same each time; tells what came of it. */
const judged = (critic: Schema.Json | TestAgent, rubric: string | undefined = JSON.stringify(criteria), passMark = 80) =>
  testWorkflow(byAgent, { input: null, passMark, maxAttempts: 3, ...(rubric === undefined ? {} : { rubric }), agent: { critic } });
/** What the judge's step saved, whether or not the run passed with it. */
const verdictIn = (test: Pick<WorkflowTest<never>, "entries">) => {
  const outcome = test.entries()[0]?.outcome;
  return outcome?.ok ? outcome.value : outcome;
};

describe("a judge that goes by criterion", () => {
  // @spec INV-WF-044
  it("asks for a result per criterion, and weighs them itself", () =>
    run(
      Effect.gen(function* () {
        // Another order than the rubric's, and a total of its own, which counts for nothing.
        const test = yield* judged({ score: 3, criteria: [...good].reverse() });
        const verdict = { score: 95, blockers: 0, note: "", passed: true, criteria: good };
        expect(test.state()).toEqual({ status: "finished", value: verdict });
        expect(test.entries()).toMatchObject([{ kind: "eval", score: 95, blockers: 0, outcome: { ok: true, value: verdict } }]);
        const [asked] = test.asked();
        for (const { id, label } of criteria) expect(asked?.prompt).toContain(`- ${id}: ${label}`);
        expect(asked?.prompt).toContain('"evidence"');
        expect(asked?.prompt).not.toContain('"problems"');
      }),
    ));

  // @spec INV-WF-044
  it("counts the hard blockers that failed, and says what the failed criteria need", () =>
    run(
      Effect.gen(function* () {
        const test = yield* judged({ criteria: [result("true", 90, false, "The date is wrong"), result("clear", 100, true, "Clear")] });
        expect(verdictIn(test)).toMatchObject({ score: 92.5, blockers: 1, passed: false, note: "Every fact is true: The date is wrong" });
        const soft = yield* judged({ criteria: [result("true", 100, true, "Fine"), result("clear", 40, false, "Too many terms")] });
        expect(soft.state()).toMatchObject({ value: { score: 85, blockers: 0, passed: true, note: "A newcomer can follow it: Too many terms" } });
      }),
    ));

  it("says what scored low when no criterion failed and the score is too low all the same", () =>
    run(
      Effect.gen(function* () {
        const test = yield* judged({ criteria: [result("true", 70, true, "Two facts have no source"), result("clear", 90, true, "Clear")] });
        expect(verdictIn(test)).toMatchObject({ score: 75, passed: false, note: "Every fact is true: Two facts have no source" });
      }),
    ));

  // @spec INV-WF-044
  it("tries an answer again that leaves a criterion out, makes one up or gives one twice", () =>
    run(
      Effect.gen(function* () {
        for (const [answer, why] of [
          [[first], 'said nothing on "clear"'],
          [[...good, result("witty", 100, true)], 'judged "witty", which is not in the rubric'],
          [[first, first, second], 'judged "true" twice'],
        ] as const) {
          const test = yield* judged({ criteria: answer });
          expect(test.asked()).toHaveLength(3);
          expect(test.state()).toMatchObject({ status: "failed", error: { signature: "no_verdict", message: `"judge" must judge each criterion of the rubric once, but it ${why}` } });
        }
        let asked = 0;
        const recovered = yield* judged(() => ({ criteria: asked++ === 0 ? [first] : good }));
        expect(recovered.state()).toMatchObject({ value: { score: 95 } });
        // A score outside the scale is no result either.
        expect((yield* judged({ criteria: [result("true", 900, true), second] })).state()).toMatchObject({ status: "failed", error: { signature: "answer_does_not_fit" } });
      }),
    ));

  // @spec INV-WF-044
  it("fails for good, before it asks anyone, when the rubric has no criteria it can read", () =>
    run(
      Effect.gen(function* () {
        const [one] = criteria;
        const unreadable = [undefined, "Be clear", "[]", '["clear"]', JSON.stringify([one, one]), JSON.stringify([{ ...one, weight: -1 }]), '[{"id":"a","label":"A","weight":1e999,"hardBlocker":false}]'];
        for (const rubric of unreadable) {
          const test = yield* testWorkflow(byAgent, { input: null, ...(rubric === undefined ? {} : { rubric }), agent: { critic: { criteria: good } } });
          expect(test.asked()).toEqual([]);
          expect(test.state()).toMatchObject({ status: "failed", error: { signature: "rubric_unreadable" } });
        }
      }),
    ));

  it("counts every criterion the same when none has a weight", () =>
    run(
      Effect.gen(function* () {
        const test = yield* judged({ criteria: [result("true", 100, true), result("clear", 51, true)] }, JSON.stringify(criteria.map((each) => ({ ...each, weight: 0 }))));
        expect(verdictIn(test)).toMatchObject({ score: 75.5, blockers: 0 });
      }),
    ));

  // @spec INV-WF-044
  it("rounds the exact mean, so that work at the pass mark passes", () => {
    const scored = (weights: ReadonlyArray<number>, scores: ReadonlyArray<number>) => {
      const rubric = weights.map((weight, place) => ({ id: `c${place}`, label: "", weight, hardBlocker: false }));
      return verdictOf(rubric, scores.map((score, place) => result(`c${place}`, score, true)), 85);
    };
    // The mean is 84.95.
    expect(scored([16, 11, 18, 8, 4, 3], [92, 78, 82, 84, 97, 77])).toMatchObject({ score: 85, passed: true });
    expect(scored([1, 1], [85, 84.8])).toMatchObject({ score: 84.9, passed: false });
    for (const size of [Number.MAX_VALUE, 1e300, 1e-300, Number.MIN_VALUE]) expect(scored([size, size, 0], [100, 80, 7]).score).toBe(90);
    expect(scored([Number.MAX_VALUE, Number.MIN_VALUE], [100, 0]).score).toBe(100);

    let seed = 1;
    const pick = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below;
    for (let turn = 0; turn < 20_000; turn++) {
      const each = Array.from({ length: 2 + pick(5) }, () => ({ weight: 1 + pick(20), score: 70 + pick(31) }));
      const total = each.reduce((sum, { weight }) => sum + weight, 0);
      const earned = each.reduce((sum, { weight, score }) => sum + weight * score, 0);
      // Rounded half up in whole numbers, where nothing is lost.
      const exact = Math.floor((20 * earned + total) / (2 * total)) / 10;
      expect(scored(each.map(({ weight }) => weight), each.map(({ score }) => score)).score).toBe(exact);
    }
  });

  // @spec INV-WF-044
  it("does not mind a space around an id, and gives back the rubric's own", () =>
    run(
      Effect.gen(function* () {
        const rubric = JSON.stringify([{ ...criteria[0], id: "true" }, { ...criteria[1], id: "clear " }]);
        for (const id of ["clear", "clear ", " clear"]) {
          const test = yield* judged({ criteria: [result("true ", 100, true), result(id, 80, true)] }, rubric);
          expect(test.asked()).toHaveLength(1);
          expect(test.asked()[0]?.prompt).toContain("- clear: A newcomer can follow it");
          expect(test.state()).toMatchObject({ value: { score: 95, criteria: [{ id: "true" }, { id: "clear " }] } });
        }
        const repeated = yield* judged({ criteria: [first, second, result(" clear", 10, false)] }, rubric);
        expect(repeated.state()).toMatchObject({ status: "failed", error: { signature: "no_verdict" } });
        const same = yield* judged({ criteria: good }, JSON.stringify([...criteria, { ...criteria[1], id: "clear " }]));
        expect(same.state()).toMatchObject({ status: "failed", error: { signature: "rubric_unreadable" } });
      }),
    ));

  it("takes the results of a handler, as data or as JSON in text", () =>
    run(
      Effect.gen(function* () {
        for (const handler of [Effect.succeed({ criteria: good }), Effect.succeed(`Done: ${JSON.stringify({ criteria: good })}`)]) {
          const checked = workflow("checked", options, () => judge("check", { by: "criterion", handler }));
          const test = yield* testWorkflow(checked, { input: null, rubric: JSON.stringify(criteria), passMark: 80 });
          expect(test.state()).toMatchObject({ value: { score: 95, passed: true, criteria: good } });
        }
        const scored = workflow("scored", options, () => judge("check", { by: "criterion", handler: Effect.succeed('{"score":95}') }));
        const test = yield* testWorkflow(scored, { input: null, rubric: JSON.stringify(criteria) });
        expect(test.state()).toMatchObject({ status: "failed", error: { signature: "no_verdict" } });
      }),
    ));

  it("does not take a handler that answers with one score", () => {
    type Handled<A> = { readonly by: "criterion"; readonly handler: StepHandler<A, never> };
    expectTypeOf<Handled<{ criteria: typeof good }>>().toExtend<JudgeOptions<never>>();
    expectTypeOf<Handled<{ score: number }>>().not.toExtend<JudgeOptions<never>>();
  });
});

describe("a judge that is given the criteria themselves", () => {
  const rules = { length: { label: "300 words at most", weight: 3, blocker: true }, links: { label: "Every link works" } } satisfies Criteria;
  const rubric = JSON.stringify([
    { id: "length", label: "300 words at most", weight: 3, hardBlocker: true },
    { id: "links", label: "Every link works", weight: 1, hardBlocker: false },
  ]);

  // @spec INV-WF-044
  it("takes a result for each under its id: whether it passed, and more where the code knows more", () =>
    run(
      Effect.gen(function* () {
        const checked = workflow("checked", options, () =>
          judge("check", { by: rules, handler: Effect.succeed({ length: { passed: true }, links: { passed: false, score: 40, evidence: "Two are dead" } }) }),
        );
        const test = yield* testWorkflow(checked, { input: null, rubric, passMark: 80 });
        const each = [result("length", 100, true), result("links", 40, false, "Two are dead")];
        expect(test.state()).toMatchObject({ value: { score: 85, blockers: 0, passed: true, note: "Every link works: Two are dead", criteria: each } });
        const failing = workflow("failing", options, () => judge("check", { by: rules, handler: Effect.succeed({ length: { passed: false }, links: { passed: true } }) }));
        const failed = yield* testWorkflow(failing, { input: null, rubric, passMark: 80 });
        expect(verdictIn(failed)).toMatchObject({ score: 25, blockers: 1, passed: false, note: "300 words at most" });
      }),
    ));

  // @spec INV-WF-044
  it("goes by the rubric of the run, which may be another one than the code's", () =>
    run(
      Effect.gen(function* () {
        const checked = workflow("checked", options, () => judge("check", { by: rules, handler: Effect.succeed({ length: { passed: true }, links: { passed: true } }) }));
        const test = yield* testWorkflow(checked, { input: null, rubric: JSON.stringify(criteria) });
        expect(test.state()).toMatchObject({ status: "failed", error: { signature: "no_verdict", message: '"check" must judge each criterion of the rubric once, but it judged "length", which is not in the rubric' } });
      }),
    ));

  it("holds the results to the criteria by type", () => {
    type Handled<A> = { readonly by: typeof rules; readonly handler: StepHandler<A, never> };
    type Judging = JudgeOptions<never, keyof typeof rules>;
    type Passed = { readonly passed: boolean };
    expectTypeOf<Handled<{ length: Passed; links: Passed }>>().toExtend<Judging>();
    expectTypeOf<Handled<Record<keyof typeof rules, Passed>>>().toExtend<Judging>();
    expectTypeOf<Handled<{ length: Passed }>>().not.toExtend<Judging>();
    // An agent is asked for all of the rubric, so it needs no list.
    type Asked = { readonly by: typeof rules; readonly agent: Agent; readonly prompt: string };
    expectTypeOf<Asked>().not.toExtend<Judging>();
  });
});

// @spec INV-WF-044
it("leaves a judge that gives one score as it was, whatever the rubric says", () =>
  run(
    Effect.gen(function* () {
      const plain = workflow("plain", options, () => judge("judge", { agent: Critic, prompt: "Judge the note" }));
      const test = yield* testWorkflow(plain, { input: null, passMark: 80, rubric: "Be clear", agent: { critic: { score: 85, blockers: 1, problems: ["shorter"] } } });
      expect(verdictIn(test)).toEqual({ score: 85, blockers: 1, note: "shorter", passed: false });
      expect(test.asked()[0]?.prompt).not.toContain('"evidence"');
    }),
  ));
