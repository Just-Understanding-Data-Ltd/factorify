import { Effect, Schema } from "effect";
import { describe, expect, expectTypeOf, it } from "vitest";
import { Agent, command, type Criteria, defineFactory, definePlugin, type Factory, humanReview, judge, step, StepContext, workflow } from "./index";
import { neverUsed, replayRun, testFactory, testWorkflow, type WorkflowTest } from "./testing";

const run = Effect.runPromise;
const died = (test: Effect.Effect<WorkflowTest<Schema.Json>>) => run(test).then(() => "nothing", String);

const criteria = { true: { label: "Every fact is true", weight: 3, blocker: true }, clear: { label: "A newcomer can follow it" } } satisfies Criteria;
const Critic = Agent("critic");
const input = Schema.Struct({ topic: Schema.optionalKey(Schema.String) });
const Tone = Schema.Literals(["direct", "dry"]);
/** What a critic says of each criterion. */
const verdict = (score: number) => ({ criteria: Object.keys(criteria).map((id) => ({ id, score, passed: true, evidence: "" })) });

/** Writes in its tone, has that judged by criterion and asks a person. A workflow of its own for each test, because what is used is counted by workflow. */
const article = () =>
  workflow("short-article", { version: 1, input, agents: [Critic], settings: { tone: Tone } }, ({ topic = "tides" }, { settings, passMark }) =>
    Effect.gen(function* () {
      yield* judge("check", { agent: Critic, by: "criterion", prompt: "Judge it" });
      yield* humanReview("approve", { show: settings.tone });
      return `${settings.tone} about ${topic}, from ${passMark}`;
    }),
  );
const arms = { direct: { settings: { tone: "direct" }, model: "small" }, dry: { id: "arm-dry", settings: { tone: "dry" } } } as const;

describe("testFactory", () => {
  it("gives the run what the factory gives it: an arm, the rubric, the pass mark and who approves", () =>
    run(
      Effect.gen(function* () {
        const editorial = defineFactory({ workflow: article(), approval: { from: 90 }, rubric: { passMark: 70, criteria }, arms });
        const waits = yield* testFactory(editorial, { arm: "dry", input: { topic: "rivers" }, agent: { critic: verdict(89) } });
        expectTypeOf(waits).toEqualTypeOf<WorkflowTest<Schema.Json>>();
        expect(waits.state()).toEqual({ status: "waiting", waitingFor: ["approve"] });
        expect(waits.asked()[0]?.prompt).toContain("Every fact is true");
        expect(yield* waits.approve("approve")).toEqual({ status: "finished", value: "dry about rivers, from 70" });
        // The first arm unless the test names one, with its model.
        const passes = yield* testFactory(editorial, { input: {}, agent: { critic: verdict(90) } });
        expect(passes.state()).toEqual({ status: "finished", value: "direct about tides, from 70" });
        expect(passes.asked()[0]?.model).toBe("small");
      }),
    ));

  it("runs a factory in the old form, and one without arms", () =>
    run(
      Effect.gen(function* () {
        const shown = workflow("old", { version: 1, input: Schema.Struct({}) }, (_input, { arm, armId }) => Effect.succeed({ arm, armId: armId ?? "" }));
        const old = defineFactory({ workflow: shown, arms: [{ slug: "warm", id: "arm-1", config: { tone: "warm" } }] });
        expect((yield* testFactory(old, { input: {} })).state()).toEqual({ status: "finished", value: { arm: { tone: "warm" }, armId: "arm-1" } });
        const bare = defineFactory({ workflow: shown, arms: {} });
        expect((yield* testFactory(bare, { input: {} })).state()).toEqual({ status: "finished", value: { arm: {}, armId: "default" } });
      }),
    ));

  it("passes work from the same score with a factory, without one, and in a replay", () =>
    run(
      Effect.gen(function* () {
        const checked = workflow("checked", { version: 1, input: Schema.Struct({}) }, () =>
          Effect.gen(function* () {
            const { passed } = yield* judge("check", { handler: Effect.succeed({ score: 84 }) });
            return yield* step(passed ? "publish" : "keep", Effect.succeed("done"));
          }),
        );
        const alone = yield* testWorkflow(checked, { input: {} });
        const made = yield* testFactory(defineFactory({ workflow: checked }), { input: {} });
        for (const test of [alone, made]) {
          expect(test.entries().map(({ name }) => name)).toEqual(["check", "keep"]);
          expect(test.state()).toMatchObject({ status: "failed", error: { signature: "below_pass_mark" } });
        }
        expect(yield* replayRun(checked, { input: {}, entries: made.entries() })).toEqual({ fits: true });
      }),
    ));

  it("names the arms there are when the one asked for is not among them", async () => {
    // As a factory whose arms the type checker does not know.
    const editorial: Factory<typeof input.Type, Schema.Json, string> = defineFactory({ workflow: article(), arms });
    expect(await died(testFactory(editorial, { arm: "drry", input: {} }))).toContain('The factory "short-article" has no arm "drry". Its arms: direct, dry');
  });

  // @spec INV-WF-121
  it("ends when another factory of its vertical has its id, and says what to write", async () => {
    const shared = article();
    const editorial = defineFactory({ workflow: shared, arms });
    const second = defineFactory({ workflow: shared, arms: { cold: { settings: { tone: "dry" } } } });
    const apart = defineFactory({ id: "apart", workflow: shared, arms });
    // Two factories that no vertical has together are nobody's mistake.
    expect(await died(testFactory(editorial, { input: {}, agent: { critic: verdict(90) } }))).toBe("nothing");
    definePlugin({ id: "example", factories: [editorial, second, apart] });
    for (const factory of [editorial, second]) {
      expect(await died(testFactory(factory, { input: {}, agent: { critic: verdict(90) } }))).toContain(
        '"Short article" (arms: cold) has the id "short-article", which "Short article" (arms: direct, dry) has too. They become one factory, with the arms of both and all else from the last one. Give one an id of its own: defineFactory({ id: "short-article-2", ... })',
      );
    }
    expect(await died(testFactory(apart, { input: {}, agent: { critic: verdict(90) } }))).toBe("nothing");
  });
});

// @spec INV-WF-123
describe("neverUsed", () => {
  it("says nothing of a factory whose tests used everything", () =>
    run(
      Effect.gen(function* () {
        const editorial = defineFactory({ workflow: article(), rubric: { passMark: 85, criteria }, arms });
        yield* testFactory(editorial, { input: {}, agent: { critic: verdict(90) } });
        expect(neverUsed(editorial)).toEqual([]);
      }),
    ));

  it("names the criteria that no judge gave a result for", () =>
    run(
      Effect.gen(function* () {
        const overall = workflow("overall", { version: 1, input }, ({ topic }, { rubric }) =>
          topic === undefined ? Effect.succeed("not judged") : judge("check", { agent: Critic, prompt: `Judge it by ${rubric ?? ""}` }),
        );
        const editorial = defineFactory({ workflow: overall, rubric: { passMark: 85, criteria } });
        yield* testFactory(editorial, { input: {} });
        expect(neverUsed(editorial)).toEqual([
          'The rubric of "overall" has the criteria "true" and "clear", and no run of these tests got as far as a judge. Test one that does, or leave them out.',
        ]);
        yield* testFactory(editorial, { input: { topic: "tides" }, agent: { critic: { score: 90 } } });
        expect(neverUsed(editorial)).toEqual([
          'The rubric of "overall" has the criteria "true" and "clear", and no judge in these tests gave a result for them. Judge by criterion, with by: "criterion", or leave them out: a judge with one score for the whole work needs only the pass mark.',
        ]);
        // The honest rubric for a judge with one score.
        expect(neverUsed(defineFactory({ workflow: overall, rubric: { passMark: 85 } }))).toEqual([]);
      }),
    ));

  it("counts a judge that is code, and one whose verdict was set aside", () =>
    run(
      Effect.gen(function* () {
        const checked = workflow("checked", { version: 1, input }, () =>
          Effect.gen(function* () {
            yield* step("write", Effect.succeed("text"));
            const { startedBefore } = yield* step("look", { success: Schema.Struct({ startedBefore: Schema.Boolean }) }, StepContext.use(({ feedback }) => Effect.succeed({ startedBefore: feedback !== undefined })));
            if (!startedBefore) yield* judge("check", { by: criteria, handler: Effect.succeed({ true: { passed: true }, clear: { passed: true } }) });
            yield* humanReview("approve");
            return "done";
          }),
        );
        const editorial = defineFactory({ workflow: checked, rubric: { passMark: 85, criteria } });
        const test = yield* testFactory(editorial, { input: {} });
        yield* test.sendBack("look", "Again");
        expect(test.entries().map(({ name }) => name)).toEqual(["write", "look", "approve"]);
        expect(neverUsed(editorial)).toEqual([]);
      }),
    ));

  it("names a setting that nothing read, over all the runs of the tests, and the arms that set it", () =>
    run(
      Effect.gen(function* () {
        const branches = workflow("branches", { version: 1, input }, ({ topic }, { arm }) =>
          topic === undefined ? Effect.succeed("short") : step("ask", StepContext.use((context) => Effect.succeed(`${JSON.stringify(arm["tone"])} ${JSON.stringify(context.arm["voice"])}`))),
        );
        const old = defineFactory({
          workflow: branches,
          arms: [
            { slug: "warm", config: { tone: "warm", voice: "low", codeModel: "small", model: "sonnet", agents: {} } },
            { slug: "cold", config: { codeModel: "large" } },
          ],
        });
        yield* testFactory(old, { input: {} });
        expect(neverUsed(old)).toHaveLength(3);
        yield* testFactory(old, { input: { topic: "tides" } });
        expect(neverUsed(old)).toEqual([
          'The arms "warm" and "cold" of "branches" set "codeModel", and nothing in these tests read it. Read it in the workflow, test the branch that does, or take it out.',
        ]);
      }),
    ));

  it("names a declared setting that the code never looks at", () =>
    run(
      Effect.gen(function* () {
        const Words = Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(300)));
        const declared = workflow("declared", { version: 1, input, settings: { tone: Tone, words: Words, pace: Words } }, (_input, { settings }) => Effect.succeed(`${settings.pace}`));
        const editorial = defineFactory({ workflow: declared, arms });
        const test = yield* testFactory(editorial, { input: {} });
        expect(test.state()).toEqual({ status: "finished", value: "300" });
        expect(neverUsed(editorial)).toEqual([
          'The arms "direct" and "dry" of "declared" set "tone", and nothing in these tests read it. Read it in the workflow, test the branch that does, or take it out.',
          'The workflow of "declared" has the setting "words", and nothing in these tests read it. Read it in the workflow, test the branch that does, or take it out.',
        ]);
      }),
    ));

  it("asks for a test of the arm that alone sets something", () =>
    run(
      Effect.gen(function* () {
        const voiced = workflow("voiced", { version: 1, input, settings: { voice: Schema.optionalKey(Schema.String) } }, (_input, { settings }) => Effect.succeed(settings.voice ?? "none"));
        const editorial = defineFactory({ workflow: voiced, arms: { plain: {}, low: { settings: { voice: "low" } } } });
        yield* testFactory(editorial, { input: {} });
        expect(neverUsed(editorial)).toEqual(['The arm "low" of "voiced" sets "voice", and no run of these tests had it. Test that arm: testFactory(factory, { arm: "low", ... }).']);
        yield* testFactory(editorial, { arm: "low", input: {} });
        expect(neverUsed(editorial)).toEqual([]);
      }),
    ));

  it("counts an arm that is handed on whole as read, and one with more settings than it can follow", () =>
    run(
      Effect.gen(function* () {
        const program = workflow("program", { version: 1, input }, (_input, { arm }) => step("make", command(["make-it"], { stdin: JSON.stringify(arm) })));
        const handed: Array<string | undefined> = [];
        const old = defineFactory({ workflow: program, arms: [{ slug: "warm", config: { tone: "warm", words: 3 } }] });
        yield* testFactory(old, { input: {}, command: ({ stdin }) => String(handed.push(stdin)) });
        expect(handed).toEqual(['{"tone":"warm","words":3}']);
        expect(neverUsed(old)).toEqual([]);

        const settings = Object.fromEntries(Array.from({ length: 40 }, (_, at) => [`setting${at}`, at]));
        const many = workflow("many", { version: 1, input }, (_input, { arm }) => Effect.succeed({ ...arm }));
        const large = defineFactory({ workflow: many, arms: [{ slug: "all", config: settings }] });
        expect((yield* testFactory(large, { input: {} })).state()).toEqual({ status: "finished", value: settings });
        const unread = workflow("unread", { version: 1, input }, (_input, { arm }) => Effect.succeed(Object.keys(arm).length));
        const unseen = defineFactory({ workflow: unread, arms: [{ slug: "all", config: settings }] });
        expect((yield* testFactory(unseen, { input: {} })).state()).toEqual({ status: "finished", value: 40 });
        expect(neverUsed(unseen).length).toBeLessThan(40);
      }),
    ));

  it("goes by the runs of testWorkflow too, and says when there were none", () =>
    run(
      Effect.gen(function* () {
        const editorial = defineFactory({ workflow: article(), rubric: { passMark: 85, criteria }, arms });
        expect(neverUsed(editorial)).toEqual(['No test has run "short-article" yet. Put this check after those that call testFactory.']);
        yield* testWorkflow(editorial.workflow, { input: {}, arm: { tone: "dry" }, rubric: JSON.stringify(editorial.rubric.criteria), agent: { critic: verdict(90) } });
        expect(neverUsed(editorial)).toEqual([]);
      }),
    ));
});
