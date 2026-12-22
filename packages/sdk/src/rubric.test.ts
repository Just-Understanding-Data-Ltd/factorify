import { Effect, Schema } from "effect";
import { describe, expect, expectTypeOf, it } from "vitest";
import { Agent, judge, type JudgeOptions, type StepHandler, workflow } from "./index";
import { type TestAgent, testWorkflow } from "./testing";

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
  testWorkflow(byAgent, { input: null, passMark, ...(rubric === undefined ? {} : { rubric }), agent: { critic } });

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
        expect(test.state()).toMatchObject({ value: { score: 92.5, blockers: 1, passed: false, note: "Every fact is true: The date is wrong" } });
        const soft = yield* judged({ criteria: [result("true", 100, true, "Fine"), result("clear", 40, false, "Too many terms")] });
        expect(soft.state()).toMatchObject({ value: { score: 85, blockers: 0, passed: true, note: "A newcomer can follow it: Too many terms" } });
      }),
    ));

  it("says what scored low when no criterion failed and the score is too low all the same", () =>
    run(
      Effect.gen(function* () {
        const test = yield* judged({ criteria: [result("true", 70, true, "Two facts have no source"), result("clear", 90, true, "Clear")] });
        expect(test.state()).toMatchObject({ value: { score: 75, passed: false, note: "Every fact is true: Two facts have no source" } });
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
        expect(test.state()).toMatchObject({ value: { score: 75.5, blockers: 0 } });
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

// @spec INV-WF-044
it("leaves a judge that gives one score as it was, whatever the rubric says", () =>
  run(
    Effect.gen(function* () {
      const plain = workflow("plain", options, () => judge("judge", { agent: Critic, prompt: "Judge the note" }));
      const test = yield* testWorkflow(plain, { input: null, passMark: 80, rubric: "Be clear", agent: { critic: { score: 85, blockers: 1, problems: ["shorter"] } } });
      expect(test.state()).toEqual({ status: "finished", value: { score: 85, blockers: 1, note: "shorter", passed: false } });
      expect(test.asked()[0]?.prompt).not.toContain('"evidence"');
    }),
  ));
