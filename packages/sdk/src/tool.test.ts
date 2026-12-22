import type { ToolAnswer } from "@tx-agent-kit/provider-core";
import { Context, Data, Effect, Schema } from "effect";
import { describe, expect, expectTypeOf, it } from "vitest";
import { Agent, agent, askAgent, defineFactory, definePlugin, judge, step, StepContext, Tool, workflow } from "./index";
import type { AgentAsk } from "./journal";
import { testWorkflow } from "./testing";

const run = Effect.runPromise;
const options = { version: 1, input: Schema.Null };

class NoSuchProduct extends Data.TaggedError("NoSuchProduct")<{ readonly message: string }> {}
const lookUpPrice = Tool("look_up_price", {
  description: "The price of a product",
  input: Schema.Struct({ sku: Schema.String.annotate({ description: "Its number" }) }),
  run: ({ sku }) => (sku === "A1" ? Effect.succeed("12 euros") : new NoSuchProduct({ message: `There is no product ${sku}` })),
});
const Writer = Agent("writer", { instanceId: "codex-main", tools: [lookUpPrice] });

/** What the fake agent hears from a tool it was given. */
const call = ({ tools = [] }: AgentAsk, name: string, input: Schema.Json): Effect.Effect<ToolAnswer> =>
  tools.find((tool) => tool.name === name)?.call(input) ?? Effect.succeed({ text: `Not given ${name}`, isError: true });
/** The outcome of a run with one question, whose agent answers with what the tool told it. */
const told = (tool: Tool, input: Schema.Json) =>
  Effect.gen(function* () {
    const heard: Array<ToolAnswer> = [];
    const test = yield* testWorkflow(
      workflow("w", options, () => Effect.map(agent("ask", { prompt: "?", tools: [tool] }), ({ value }) => value)),
      { input: null, agent: (ask) => Effect.map(call(ask, tool.name, input), (answer) => (heard.push(answer), "Done")) },
    );
    return { heard: heard[0], state: test.state(), asked: test.asked() };
  });

describe("a tool", () => {
  it("is called with typed input, and tells the agent its answer", () =>
    run(
      Effect.gen(function* () {
        const { heard, state, asked } = yield* told(lookUpPrice, { sku: "A1" });
        expect(heard).toEqual({ text: "12 euros", isError: false });
        expect(state).toEqual({ status: "finished", value: "Done" });
        expect(asked[0]?.tools).toMatchObject([
          {
            name: "look_up_price",
            description: "The price of a product",
            inputSchema: { type: "object", properties: { sku: { type: "string", description: "Its number" } }, required: ["sku"] },
          },
        ]);
      }),
    ));

  it("reads its input and writes its output by their schemas", () =>
    run(
      Effect.gen(function* () {
        const nextDay = Tool("next_day", {
          description: "The day after",
          input: Schema.Struct({ day: Schema.Date }),
          output: Schema.Struct({ day: Schema.Date }),
          run: ({ day }) => Effect.succeed({ day: new Date(day.getTime() + 86_400_000) }),
        });
        expect((yield* told(nextDay, { day: "2026-01-31T00:00:00.000Z" })).heard).toEqual({ text: '{"day":"2026-02-01T00:00:00.000Z"}', isError: false });
      }),
    ));

  // @spec INV-WF-TOOL-FAILURE-IS-TOLD
  it("tells the agent of input that does not fit, a failure and a crash, and the step goes on", () =>
    run(
      Effect.gen(function* () {
        const crashes = Tool("crashes", { description: "Crashes", input: Schema.Struct({}), run: () => Effect.die("Out of paper") });
        const ofItself = Tool("stops", { description: "Stops itself", input: Schema.Struct({}), run: () => Effect.interrupt });
        const answers = [yield* told(lookUpPrice, { sku: 7 }), yield* told(lookUpPrice, { sku: "B2" }), yield* told(crashes, {}), yield* told(ofItself, {})];
        expect(answers.map(({ heard }) => heard?.isError)).toEqual([true, true, true, true]);
        const texts = answers.map(({ heard }) => heard?.text ?? "");
        expect(texts[0]).toMatch(/^The input does not fit: [^]*sku/);
        expect(texts[1]).toBe("There is no product B2");
        expect(texts[2]).toContain("Out of paper");
        expect(answers.map(({ state }) => state)).toEqual(answers.map(() => ({ status: "finished", value: "Done" })));
      }),
    ));

  it("may use what its step has, and resources of its own that it lets go of", () =>
    run(
      Effect.gen(function* () {
        const released: Array<string> = [];
        const nested = Tool("second_opinion", {
          description: "Asks another agent",
          input: Schema.Struct({}),
          run: () =>
            Effect.gen(function* () {
              const { step: name, addCost } = yield* StepContext;
              yield* Effect.addFinalizer(() => Effect.sync(() => released.push(name)));
              yield* addCost({ millicents: 5 });
              const { value } = yield* askAgent({ instanceId: "pi", prompt: "Is it good?" });
              return value;
            }),
        });
        const test = yield* testWorkflow(
          workflow("w", options, () => Effect.map(agent("ask", { prompt: "?", tools: [nested] }), ({ value }) => value)),
          {
            input: null,
            agent: (ask) => (ask.instanceId === "pi" ? "It is" : Effect.map(call(ask, "second_opinion", {}), ({ text }) => `${text}, and released ${released.join()}`)),
          },
        );
        expect(test.state()).toEqual({ status: "finished", value: "It is, and released ask" });
        expect(test.entries()[0]).toMatchObject({ costMillicents: 5, agents: [{ instanceId: "claude", tools: ["second_opinion"] }, { instanceId: "pi" }] });
      }),
    ));

  it("answers with what its output's schema says, or with text", () => {
    const base = { description: "", input: Schema.Struct({}) };
    Tool("a", { ...base, run: () => Effect.succeed("text") });
    Tool("b", { ...base, output: Schema.Number, run: () => Effect.succeed(3) });
    // @ts-expect-error a number needs a schema that says so
    Tool("c", { ...base, run: () => Effect.succeed(3) });
    // @ts-expect-error not what the schema says
    Tool("d", { ...base, output: Schema.Number, run: () => Effect.succeed(true) });
    class Shop extends Context.Service<Shop, { readonly open: boolean }>()("test/Shop") {}
    // @ts-expect-error a step has no such service to give it
    Tool("e", { ...base, run: () => Shop.use(({ open }) => Effect.succeed(String(open))) });
    expectTypeOf(lookUpPrice).toEqualTypeOf<Tool>();
  });
});

describe("the tools of an agent", () => {
  const other = Tool("other", { description: "Another", input: Schema.Struct({}), run: () => Effect.succeed("other") });
  const named = (ask: { readonly tools?: ReadonlyArray<{ readonly name: string }> } | undefined) => ask?.tools?.map(({ name }) => name);

  // @spec INV-WF-TOOLS-ARE-CODE
  it("come with it whatever the arm, and only their names are kept", () =>
    run(
      Effect.gen(function* () {
        const both = workflow("w", options, () =>
          Effect.gen(function* () {
            const first = yield* agent("draft", { agent: Writer, prompt: "Write", tools: [other] });
            const second = yield* agent("fix", { thread: first.thread, prompt: "Shorten it.", tools: [other] });
            const third = yield* agent("title", { thread: second.thread, prompt: "Name it." });
            return yield* judge("judge", { agent: Writer, prompt: `Is ${third.value} good?` });
          }),
        );
        const test = yield* testWorkflow(both, {
          input: null,
          arm: { agents: { writer: { instanceId: "pi" } } },
          agent: (_ask, name) => (name === "judge" ? { score: 90 } : `The ${name}`),
        });
        expect(test.state().status).toBe("finished");
        expect(test.asked().map(({ instanceId }) => instanceId)).toEqual(["pi", "pi", "pi", "pi"]);
        // A conversation carried on is given what its own step says.
        const names = [["look_up_price", "other"], ["other"], undefined, ["look_up_price"]];
        expect(test.asked().map(named)).toEqual(names);
        expect(test.entries().map(({ agents }) => agents?.[0]?.tools)).toEqual(names);
        const kept = JSON.stringify(test.entries());
        expect(kept).not.toContain("The price of a product");
        expect(test.entries()[0]?.outcome).toEqual({ ok: true, value: { value: "The draft", thread: { agent: "writer", instanceId: "pi", sessionId: "test-session-1", turn: 1 } } });

        const factory = defineFactory({
          id: "a",
          name: "A",
          outputType: "text/markdown",
          workflow: both,
          agents: [Writer, Agent("critic")],
          rubric: { passMark: 1, criteria: [] },
          arms: [],
        });
        expect(definePlugin({ id: "p", name: "P", factories: [factory] }).factories[0]?.agents).toEqual([
          { name: "writer", instanceId: "codex-main", tools: ["look_up_price"] },
          { name: "critic" },
        ]);
      }),
    ));

  it("cannot be set by an arm", () =>
    run(
      Effect.gen(function* () {
        const asks = workflow("w", options, () => Effect.as(agent("a", { agent: Writer, prompt: "?" }), null));
        const test = yield* testWorkflow(asks, { input: null, arm: { agents: { writer: { tools: ["other"] } } }, agent: () => "fine" });
        expect(test.state()).toMatchObject({ status: "failed", error: { signature: "arm_malformed" } });
      }),
    ));

  it("must have names of their own, that every agent takes, and an object for their input", () =>
    run(
      Effect.gen(function* () {
        const base = { description: "", run: () => Effect.succeed("") };
        const refusalOf = (...tools: ReadonlyArray<Tool>) =>
          Effect.gen(function* () {
            const test = yield* testWorkflow(
              workflow("w", options, () => step("mix", Effect.map(askAgent({ agent: Writer, prompt: "?", tools }), ({ value }) => value))),
              { input: null, agent: () => "fine" },
            );
            expect(test.asked()).toEqual([]);
            const state = test.state();
            return state.status === "failed" ? `${state.error.signature}: ${state.error.message}` : state.status;
          });
        expect(yield* refusalOf(lookUpPrice)).toBe('tool_malformed: The agent is given two tools named "look_up_price"');
        for (const name of ["", "look-up", "1st", "a.b", "a".repeat(41)]) {
          expect(yield* refusalOf(Tool(name, { ...base, input: Schema.Struct({}) }))).toContain(`cannot be named "${name}"`);
        }
        const odd = [
          Tool("odd", { ...base, input: Schema.String }),
          Tool("odd", { ...base, input: Schema.Array(Schema.String) }),
          Tool("odd", { ...base, input: Schema.Union([Schema.Struct({ a: Schema.String }), Schema.Struct({ b: Schema.String })]) }),
        ];
        for (const tool of odd) {
          expect(yield* refusalOf(tool)).toContain('The input of the tool "odd" must be an object');
        }
      }),
    ));

  it("describe their input by itself, also when its parts have names", () =>
    run(
      Effect.gen(function* () {
        const Size = Schema.Struct({ width: Schema.Int }).annotate({ identifier: "Size" });
        class Order extends Schema.Class<Order>("Order")({ size: Size, spare: Size }) {}
        const order = Tool("order", { description: "", input: Order, run: ({ size }) => Effect.succeed(`${size.width} wide`) });
        const { asked, heard } = yield* told(order, { size: { width: 2 }, spare: { width: 1 } });
        expect(heard).toEqual({ text: "2 wide", isError: false });
        expect(asked[0]?.tools?.[0]?.inputSchema).toMatchObject({
          type: "object",
          properties: { size: { $ref: "#/$defs/Size" } },
          $defs: { Size: { type: "object" } },
        });
        const nothing = Tool("now", { description: "", input: Schema.Struct({}), run: () => Effect.succeed("noon") });
        expect((yield* told(nothing, {})).asked[0]?.tools?.[0]?.inputSchema).toEqual({ type: "object", properties: {} });
      }),
    ));
});
