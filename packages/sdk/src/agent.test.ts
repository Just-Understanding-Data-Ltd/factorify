import { Effect, Schema } from "effect";
import { describe, expect, expectTypeOf, it } from "vitest";
import { Agent, agent, type AgentAnswer, type AgentOptions, type AgentThread, askAgent, judge, step, StepContext, StepError, workflow } from "./index";
import { testWorkflow } from "./testing";
import type { Whom } from "./settings";

const run = Effect.runPromise;
const options = { version: 1, input: Schema.Null };
const Facts = Schema.Struct({ facts: Schema.Array(Schema.String), sources: Schema.Int });
type Facts = typeof Facts.Type;

const Researcher = Agent("researcher", { instanceId: "claude-work", model: "opus", reasoning: "high", options: { fastMode: true } });
const Writer = Agent("writer", { instanceId: "codex-main", instructions: "Write plainly." });

// Stages are functions: what one needs from another is in its parameters.
const research = (title: string) => agent("research", { agent: Researcher, prompt: `Facts about ${title}`, returns: Facts });
const draft = ({ facts }: Facts) => agent("draft", { agent: Writer, prompt: `Write from: ${facts.join("; ")}` });

const article = workflow("article", options, () =>
  Effect.gen(function* () {
    const found = yield* research("rivers");
    const first = yield* draft(found.value);
    const fixed = yield* agent("fix", { thread: first.thread, prompt: "Shorten it." });
    return fixed.value;
  }),
);
const facts = { facts: ["long", "wet"], sources: 2 };

describe("agent", () => {
  it("hands a typed answer to the next step, and carries a conversation on", () =>
    run(
      Effect.gen(function* () {
        const test = yield* testWorkflow(article, { input: null, agent: { researcher: facts, writer: "A long article", fix: "An article" } });
        expect(test.state()).toEqual({ status: "finished", value: "An article" });

        const [first, second, third] = test.asked();
        expect(first).toMatchObject({ step: "research", agent: "researcher", instanceId: "claude-work", model: "opus", reasoning: "high", options: { fastMode: true } });
        expect(first?.prompt).toContain('Facts about rivers\n\nAnswer only with JSON');
        expect(first?.prompt).toContain('"sources"');
        expect(second).toEqual({ step: "draft", agent: "writer", instanceId: "codex-main", prompt: "Write plainly.\n\nWrite from: long; wet" });
        // The thread keeps its agent, and the agent has had its instructions.
        const thread = { agent: "writer", instanceId: "codex-main", sessionId: "test-session-2", turn: 1 };
        expect(third).toEqual({ step: "fix", agent: "writer", instanceId: "codex-main", prompt: "Shorten it.", thread });
        expect(test.entries().at(-1)?.outcome).toEqual({ ok: true, value: { value: "An article", thread: { ...thread, turn: 2 } } });
        expect(test.entries().map(({ agents }) => agents)).toEqual([
          [{ agent: "researcher", instanceId: "claude-work", model: "opus", reasoning: "high", options: { fastMode: true } }],
          [{ agent: "writer", instanceId: "codex-main" }],
          [{ agent: "writer", instanceId: "codex-main" }],
        ]);
      }),
    ));

  // @spec INV-WF-085
  it("is told, and so is a handler, when an earlier attempt started the step and did not finish it", () =>
    run(
      Effect.gen(function* () {
        const busy = new StepError({ signature: "busy", message: "It is busy", retryable: true });
        const seen: Array<boolean> = [];
        const send = step("send", StepContext.use(({ startedBefore }) => (seen.push(startedBefore) === 1 ? busy : Effect.succeed("sent"))));
        const answers = [busy, "A draft"];
        const test = yield* testWorkflow(workflow("w", options, () => Effect.andThen(send, agent("draft", { prompt: "Write." }))), {
          input: null,
          agent: () => answers.shift() ?? "",
        });
        expect(seen).toEqual([false, true]);
        const cutOff = "An earlier try at this did not finish. Files it made and things it did may remain: check before you do them again.";
        expect(test.asked()).toMatchObject([{ prompt: "Write." }, { prompt: `Write.\n\n${cutOff}`, cutOff }]);
        expect(test.asked()[0]).not.toHaveProperty("cutOff");
      }),
    ));

  it("finds the data in an answer that wraps it, and asks again when it does not fit", () =>
    run(
      Effect.gen(function* () {
        const answers = ["No idea", '{"facts":"long","sources":1}', 'Here you are:\n```json\n{"facts":["long"],"sources":1}\n```'];
        const test = yield* testWorkflow(workflow("w", options, () => Effect.map(research("rivers"), ({ value }) => value)), {
          input: null,
          agent: () => answers.shift() ?? "",
        });
        expect(test.state()).toEqual({ status: "finished", value: { facts: ["long"], sources: 1 } });
        expect(test.asked()).toHaveLength(3);
      }),
    ));

  it("is not misled by a bracket before or after the data, and takes no part of an answer for the whole", () =>
    run(
      Effect.gen(function* () {
        const asked = (text: string) =>
          testWorkflow(workflow("w", options, () => Effect.map(research("rivers"), ({ value }) => value)), { input: null, maxAttempts: 1, agent: () => text });
        for (const text of ['See [1]: {"facts":["long"],"sources":1}', '{"facts":["long"],"sources":1}\n\nFrom [a page](http://x).']) {
          expect((yield* asked(text)).state(), text).toEqual({ status: "finished", value: { facts: ["long"], sources: 1 } });
        }
        const refused = yield* asked('{"facts":"long","sources":1} [1]');
        expect(refused.state()).toMatchObject({ status: "failed", error: { signature: "answer_does_not_fit" } });
        expect(JSON.stringify(refused.state())).toContain("facts");
        const names = agent("names", { prompt: "Names?", returns: Schema.Array(Schema.String) });
        const part = yield* testWorkflow(workflow("w", options, () => Effect.map(names, ({ value }) => value)), {
          input: null,
          maxAttempts: 1,
          agent: () => '{"error":"no","partial":["a"]}',
        });
        expect(part.state()).toMatchObject({ status: "failed", error: { signature: "answer_does_not_fit" } });
      }),
    ));

  it("answers with what the schema makes of the JSON, also when it is replayed", () =>
    run(
      Effect.gen(function* () {
        const dated = workflow("w", { ...options, output: Schema.Date }, () => Effect.map(agent("when", { prompt: "When?", returns: Schema.Struct({ day: Schema.Date }) }), ({ value }) => value.day));
        const test = yield* testWorkflow(dated, { input: null, agent: { when: { day: "2026-01-02T00:00:00.000Z" } } });
        expect(test.state()).toEqual({ status: "finished", value: new Date("2026-01-02T00:00:00.000Z") });
        const yes = yield* testWorkflow(workflow("w", options, () => Effect.map(agent("is-it", { prompt: "Is it?", returns: Schema.Boolean }), ({ value }) => value)), {
          input: null,
          agent: { "is-it": "```json\ntrue\n```" },
        });
        expect(yes.state()).toEqual({ status: "finished", value: true });
      }),
    ));

  it("starts again from the turn before a step that a rewind forgot", () =>
    run(
      Effect.gen(function* () {
        const reviewed = workflow("w", options, () =>
          Effect.gen(function* () {
            const first = yield* agent("draft", { prompt: "Write" });
            const fixed = yield* agent("fix", { thread: first.thread, prompt: "Shorten it." });
            return yield* agent("title", { thread: fixed.thread, prompt: "Name it." });
          }),
        );
        const test = yield* testWorkflow(reviewed, { input: null, agent: (_ask, name) => `The ${name}` });
        yield* test.sendBack("fix", "Too short");

        const [, fix, , fixAgain, titleAgain] = test.asked();
        expect(fix?.thread).toMatchObject({ sessionId: "test-session-1", turn: 1 });
        expect(fixAgain?.thread).toEqual(fix?.thread);
        expect(fixAgain?.prompt).toBe("Shorten it.\n\nYour previous version:\nThe fix\n\nIt was sent back with this note:\nToo short");
        // The session has gone on past that turn, so the conversation goes on in a copy.
        expect(titleAgain?.thread).toMatchObject({ sessionId: "test-session-2", turn: 2 });
      }),
    ));
});

describe("who is asked", () => {
  /** Whom a step asks, and what it needs of its worker. */
  const asked = (step: Exclude<Whom, { readonly thread: AgentThread }>, arm: Schema.JsonObject = {}) =>
    Effect.gen(function* () {
      const needs: Array<string> = [];
      const test = yield* testWorkflow(
        workflow("w", options, () => Effect.as(agent("a", { ...step, prompt: "?" }), null)),
        { input: null, arm, agent: () => "fine", takeRoom: (needed) => Effect.sync(() => (needs.push(...needed), "taken" as const)) },
      );
      const { prompt: _, step: __, ...whom } = test.asked()[0] ?? { prompt: "", step: "" };
      return { ...whom, needs };
    });

  it("is decided by the step, then the arm's replacement, the agent, the arm's provider, and the default", () =>
    run(
      Effect.gen(function* () {
        const arm = { provider: "pi", model: "small" };
        const replaced = { ...arm, agents: { researcher: { instanceId: "claude-home", model: "haiku" } } };
        expect(yield* asked({})).toEqual({ instanceId: "claude", needs: ["agent:claude"] });
        expect(yield* asked({}, arm)).toEqual({ instanceId: "pi", model: "small", needs: ["agent:pi"] });
        expect(yield* asked({ agent: Agent("critic") }, replaced)).toMatchObject({ agent: "critic", instanceId: "pi", model: "small" });
        expect(yield* asked({ agent: Researcher }, arm)).toMatchObject({ instanceId: "claude-work", model: "opus" });
        expect(yield* asked({ agent: Researcher }, replaced)).toEqual({ agent: "researcher", instanceId: "claude-home", model: "haiku", reasoning: "high", needs: ["agent:claude-home"] });
        expect(yield* asked({ agent: Researcher, model: "sonnet" }, replaced)).toMatchObject({ instanceId: "claude-home", model: "sonnet" });
        expect(yield* asked({ instanceId: "claude-work" }, arm)).toEqual({ instanceId: "claude-work", needs: ["agent:claude-work"] });
      }),
    ));

  it("merges settings one by one, and leaves a model and options behind with what they belonged to", () =>
    run(
      Effect.gen(function* () {
        const whole = { agent: "researcher", instanceId: "claude-work", model: "opus", reasoning: "high", options: { fastMode: true }, needs: ["agent:claude-work"] };
        const arm = (researcher: Schema.JsonObject) => asked({ agent: Researcher }, { agents: { researcher } });
        expect(yield* arm({ reasoning: "low" })).toEqual({ ...whole, reasoning: "low" });
        expect(yield* arm({ options: { contextWindow: "1m" } })).toEqual({ ...whole, options: { fastMode: true, contextWindow: "1m" } });
        expect(yield* arm({ instanceId: "claude-work", model: "opus" })).toEqual(whole);
        const { options: _, model: __, ...kept } = whole;
        expect(yield* arm({ model: "sonnet" })).toEqual({ ...kept, model: "sonnet" });
        expect(yield* arm({ instanceId: "codex-main" })).toEqual({ ...kept, instanceId: "codex-main", needs: ["agent:codex-main"] });
        expect(yield* asked({ agent: Researcher, reasoning: "max" }, { agents: { researcher: { reasoning: "low" } } })).toEqual({ ...whole, reasoning: "max" });
        // An arm's own reasoning is for the agents that set none.
        expect(yield* asked({ agent: Writer }, { reasoning: "minimal" })).toMatchObject({ instanceId: "codex-main", reasoning: "minimal" });
        expect(yield* asked({ agent: Researcher }, { reasoning: "minimal" })).toEqual(whole);
      }),
    ));

  it("refuses an arm whose settings are malformed", () =>
    run(
      Effect.gen(function* () {
        const replacing = [["writer"], { writer: "codex-main" }, { writer: { instance: "codex-main" } }, { writer: { instanceId: "" } }, { writer: { reasoning: "highest" } }];
        for (const arm of [...replacing.map((agents) => ({ agents })), { reasoning: "highest" }, { model: 5 }]) {
          const test = yield* testWorkflow(article, { input: null, arm, agent: { researcher: facts, writer: "text" } });
          expect(test.state()).toMatchObject({ status: "failed", error: { signature: "arm_malformed" } });
          expect(test.asked()).toEqual([]);
        }
      }),
    ));
});

describe("agents in other steps", () => {
  it("asks from inside a step, which goes to a worker that has the agent an arm chose", () =>
    run(
      Effect.gen(function* () {
        const needs: Array<ReadonlyArray<string>> = [];
        const mixed = workflow("w", options, () =>
          step("mix", { needs: ["gpu", Writer] }, Effect.map(askAgent({ agent: Writer, prompt: "Write", returns: Schema.Array(Schema.String) }), ({ value }) => value.join(" "))),
        );
        const test = yield* testWorkflow(mixed, {
          input: null,
          arm: { agents: { writer: { instanceId: "pi" } } },
          agent: { writer: ["one", "two"] },
          takeRoom: (needed) => Effect.sync(() => (needs.push(needed), "taken" as const)),
        });
        expect(test.state()).toEqual({ status: "finished", value: "one two" });
        expect(needs).toEqual([["gpu", "agent:pi"]]);
        expect(test.asked()).toMatchObject([{ step: "mix", agent: "writer", instanceId: "pi" }]);
      }),
    ));

  it("tells an agent that judges how to give its verdict", () =>
    run(
      Effect.gen(function* () {
        const judged = workflow("w", options, () => judge("judge", { agent: Agent("critic"), prompt: "Is it clear?" }));
        const test = yield* testWorkflow(judged, { input: null, passMark: 80, agent: { critic: { score: 85, problems: ["shorter"] } } });
        expect(test.state()).toEqual({ status: "finished", value: { score: 85, blockers: 0, note: "shorter", passed: true } });
        expect(test.asked()[0]?.prompt).toContain('"problems"');
        const vague = yield* testWorkflow(judged, { input: null, agent: { critic: "It is lovely" } });
        expect(vague.state()).toMatchObject({ status: "failed", error: { signature: "answer_does_not_fit" } });
      }),
    ));

  it("fails a test that forgot an agent, by name", () =>
    run(
      Effect.gen(function* () {
        const test = yield* testWorkflow(article, { input: null, agent: { researcher: facts } });
        expect(test.state()).toMatchObject({
          status: "failed",
          error: { signature: "not_in_test", message: 'Step "draft" used the agent "writer", which this test does not provide' },
        });
      }),
    ));
});

describe("types", () => {
  it("knows an answer by its schema, and as text without one", () => {
    expectTypeOf<Effect.Success<ReturnType<typeof research>>>().toEqualTypeOf<AgentAnswer<Facts>>();
    expectTypeOf<Effect.Success<ReturnType<typeof draft>>>().toEqualTypeOf<AgentAnswer<string>>();
    expectTypeOf<AgentAnswer<string>>().not.toExtend<Parameters<typeof draft>[0]>();
    expectTypeOf(askAgent({ prompt: "?", returns: Facts })).toEqualTypeOf<Effect.Effect<AgentAnswer<Facts>, StepError, StepContext>>();
    expectTypeOf<AgentThread>().toExtend<Schema.Json>();
  });

  it("does not take an agent or an instance as well as a thread", () => {
    type Options = AgentOptions<never>;
    type Thread = { prompt: string; thread: AgentThread };
    expectTypeOf<Thread>().toExtend<Options>();
    expectTypeOf<{ prompt: string; agent: typeof Writer; instanceId: string; model: string }>().toExtend<Options>();
    expectTypeOf<Thread & { agent: typeof Writer }>().not.toExtend<Options>();
    expectTypeOf<Thread & { instanceId: string }>().not.toExtend<Options>();
    expectTypeOf<Thread & { model: string }>().not.toExtend<Options>();
    expectTypeOf<Thread & { reasoning: "low" }>().not.toExtend<Options>();
  });
});
