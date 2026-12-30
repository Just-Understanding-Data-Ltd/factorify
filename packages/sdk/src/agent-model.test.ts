/** A step that asks its agent through effect/ai. */
import { describe, expect, it } from "@effect/vitest";
import { Data, Effect, FileSystem, Layer, Schema, Scope, Stream } from "effect";
import { AiError, Chat, LanguageModel, Tool, Toolkit } from "effect/ai";
import { Workflow } from "effect/workflow";
import { Agent, agentModel, agentThread, type AgentThread, defineFactory, definePlugin, step, StepContext, StepError, StepFailed, throughAgent, workflow } from "./index";
import { testWorkflow } from "./testing";

const options = { version: 1, input: Schema.Null };
const HAIKU = { instanceId: "claude-home", model: "haiku" };
const Writer = Agent("writer", { instanceId: "claude", model: "opus", instructions: "Write plainly.", fallbacks: [HAIKU] });
const City = Schema.Struct({ city: Schema.String, people: Schema.Number });

/** A workflow of one step, which asks the writer what `ask` asks of a language model. */
const asking = (ask: Effect.Effect<string, AiError.AiError, LanguageModel.LanguageModel>) =>
  workflow("w", options, () => step("ask", { needs: [Writer] }, ask.pipe(throughAgent({ agent: Writer }))));
const askingForCity = workflow("w", options, () =>
  step("ask", { needs: [Writer], success: City }, Effect.map(LanguageModel.generateObject({ prompt: "Name a city", schema: City }), ({ value }) => value).pipe(throughAgent({ agent: Writer }))),
);

describe("a step that asks its agent through effect/ai", () => {
  it.effect("has the agent's text, and asks as any step does: its instructions, what the system says and the question", () => Effect.gen(function* () {
    const prompt = [
      { role: "system" as const, content: "You are terse." },
      { role: "user" as const, content: "Name a river" },
    ];
    const test = yield* testWorkflow(asking(Effect.map(LanguageModel.generateText({ prompt }), ({ text }) => text)), { input: null, agent: { writer: "The Aire" } });
    expect(test.state()).toEqual({ status: "finished", value: "The Aire" });
    expect(test.asked()).toEqual([{ step: "ask", agent: "writer", instanceId: "claude", model: "opus", prompt: "Write plainly.\n\nYou are terse.\n\nName a river" }]);
    expect(test.entries().at(-1)?.agents).toEqual([{ agent: "writer", instanceId: "claude", model: "opus" }]);
  }));

  it.effect("tells the agent what was said before, when the prompt has a conversation", () => Effect.gen(function* () {
    const prompt = [
      { role: "user" as const, content: "Name a river" },
      { role: "assistant" as const, content: "The Aire" },
      { role: "user" as const, content: "And another" },
    ];
    const test = yield* testWorkflow(asking(Effect.map(LanguageModel.generateText({ prompt }), ({ text }) => text)), { input: null, agent: { writer: "The Calder" } });
    expect(test.asked()[0]?.prompt).toContain("<your-answer>\nThe Aire\n</your-answer>");
    expect(test.asked()[0]?.prompt).toMatch(/And another$/);
  }));

  it.effect("has an object by its schema, which the agent is told and held to", () => Effect.gen(function* () {
    const test = yield* testWorkflow(askingForCity, { input: null, agent: { writer: 'Here it is:\n```json\n{"city":"Leeds","people":800000}\n```' } });
    expect(test.state()).toEqual({ status: "finished", value: { city: "Leeds", people: 800000 } });
    expect(test.asked()[0]?.prompt).toContain("Name a city\n\nAnswer only with JSON that fits this JSON Schema:");
    expect(test.asked()[0]?.answerSchema).toMatchObject({ type: "object", required: ["city", "people"] });
  }));

  it.effect("fails the step as an answer that does not fit does, to be tried again", () => Effect.gen(function* () {
    const test = yield* testWorkflow(askingForCity, { input: null, agent: { writer: '{"city":"Leeds"}' } });
    expect(test.state()).toMatchObject({ status: "failed", error: { signature: "answer_does_not_fit" } });
  }));

  it.effect("streams the answer, which comes whole once the agent has given it", () => Effect.gen(function* () {
    const ask = Stream.runCollect(LanguageModel.streamText({ prompt: "Name a river" })).pipe(
      Effect.map((parts) => parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("")),
    );
    const test = yield* testWorkflow(asking(ask), { input: null, agent: { writer: "The Aire" } });
    expect(test.state()).toEqual({ status: "finished", value: "The Aire" });
  }));

  it.effect("is stood in for by a fallback when the agent has no room, as any step is", () => Effect.gen(function* () {
    const test = yield* testWorkflow(asking(Effect.map(LanguageModel.generateText({ prompt: "Write" }), ({ text }) => text)), {
      input: null,
      agent: ({ instanceId }) => (instanceId === "claude" ? new StepError({ signature: "provider_rate_limit_claude", message: "No room", retryable: true }) : `By ${instanceId}`),
    });
    expect(test.state()).toEqual({ status: "finished", value: "By claude-home" });
  }));

  it.effect("tells a usage limit and a lost sign-in by their kind, and fails the step with what the agent failed with", () => Effect.gen(function* () {
    const failing = (signature: string, kind: Set<string>) =>
      testWorkflow(asking(Effect.map(LanguageModel.generateText({ prompt: "Write" }).pipe(Effect.tapError((error) => Effect.sync(() => kind.add(error.reason._tag)))), ({ text }) => text)), {
        input: null,
        agent: () => new StepError({ signature, message: "No", retryable: signature !== "agent_signed_out" }),
      });
    // A step that may be tried again is asked more than once.
    const kinds = new Set<string>();
    for (const signature of ["provider_rate_limit_claude", "agent_signed_out", "agent_timed_out"]) {
      const test = yield* failing(signature, kinds);
      expect(test.state()).toMatchObject({ status: "failed", error: { signature, message: "No" } });
    }
    expect([...kinds]).toEqual(["RateLimitError", "AuthenticationError", "InternalProviderError"]);
  }));

  it.effect("puts a picture of the prompt in the folder that the agent works in", () => Effect.gen(function* () {
    const written: Array<string> = [];
    const files = FileSystem.makeNoop({ makeDirectory: () => Effect.void, writeFile: (path) => Effect.sync(() => void written.push(path)) });
    const content = [
      { type: "text" as const, text: "What does this show?" },
      { type: "file" as const, mediaType: "image/png", fileName: "chart.png", data: new Uint8Array([1, 2, 3]) },
    ];
    const ask = Effect.map(LanguageModel.generateText({ prompt: [{ role: "user" as const, content }] }), ({ text }) => text);
    const looking = workflow("w", options, () => step("ask", { needs: [Writer] }, ask.pipe(throughAgent({ agent: Writer }), Effect.provideService(FileSystem.FileSystem, files))));
    const test = yield* testWorkflow(looking, { input: null, agent: { writer: "A bar chart" } });
    expect(test.state()).toEqual({ status: "finished", value: "A bar chart" });
    expect(written).toHaveLength(1);
    expect(written[0]).toMatch(/^\/test-run\/attached\/[0-9a-f]{8}-chart\.png$/);
    expect(test.asked()[0]?.prompt).toContain(`"${written[0]?.replace("/test-run/", "")}" (image/png)`);
  }));

  it.effect("refuses a toolkit whose handlers are not provided in the Effect context", () => Effect.gen(function* () {
    const LookUp = Tool.make("LookUp", { description: "Looks up", parameters: Schema.Struct({ sku: Schema.String }), success: Schema.String });
    const ask = Effect.map(LanguageModel.generateText({ prompt: "How much?", toolkit: Toolkit.make(LookUp), disableToolCallResolution: true }), ({ text }) => text);
    const test = yield* testWorkflow(asking(ask), { input: null, agent: { writer: "12" } });
    expect(test.state()).toMatchObject({ status: "failed", error: { signature: "agent_request_unaskable" } });
    expect(test.asked()).toHaveLength(0);
  }));

  it.effect("runs an effect/ai Toolkit passed to generateText, generateObject, and Chat with handlers provided inside or outside throughAgent", () => Effect.gen(function* () {
    class NoStock extends Data.TaggedError("NoStock")<{ readonly message: string }> {}
    const LookUp = Tool.make("look_up_price", {
      description: "Looks up price",
      parameters: Schema.Struct({ sku: Schema.String }),
      success: Schema.String,
      failure: Schema.instanceOf(NoStock),
      dependencies: [StepContext, Scope.Scope],
    });
    const Prices = Toolkit.make(LookUp);
    const released: Array<string> = [];
    const handlers = yield* Prices.toHandlers({
      look_up_price: ({ sku }) =>
        Effect.gen(function* () {
          const { step: name, addCost } = yield* StepContext;
          yield* Effect.addFinalizer(() => Effect.sync(() => void released.push(`${name}:${sku}`)));
          yield* addCost({ millicents: 7 });
          return sku === "A1" ? "12 euros" : yield* new NoStock({ message: `No stock for ${sku}` });
        }),
    });

    // Handlers provided INSIDE throughAgent
    const inside = workflow("w", options, () =>
      step(
        "ask",
        { needs: [Writer], success: City },
        LanguageModel.generateObject({ prompt: "Name a city after checking A1", schema: City, toolkit: Prices }).pipe(
          Effect.map(({ value }) => value),
          Effect.provide(handlers),
          throughAgent({ agent: Writer }),
        ),
      ),
    );
    const testInside = yield* testWorkflow(inside, {
      input: null,
      agent: (ask) =>
        Effect.gen(function* () {
          const tool = ask.tools?.find(({ name }) => name === "look_up_price");
          const ok = yield* tool?.call({ sku: "A1" }) ?? Effect.succeed({ text: "missing", isError: true });
          const bad = yield* tool?.call({ sku: "B2" }) ?? Effect.succeed({ text: "missing", isError: true });
          expect(ok).toEqual({ text: "12 euros", isError: false });
          expect(bad).toEqual({ text: "No stock for B2", isError: true });
          return { city: "Leeds", people: 800000 };
        }),
    });
    expect(testInside.state()).toEqual({ status: "finished", value: { city: "Leeds", people: 800000 } });
    expect(testInside.entries()[0]).toMatchObject({ costMillicents: 14, agents: [{ agent: "writer", tools: ["look_up_price"] }] });
    expect(released).toEqual(["ask:A1", "ask:B2"]);

    // Handlers provided OUTSIDE throughAgent + Chat
    const outside = workflow("w", options, () =>
      step(
        "chat",
        { needs: [Writer] },
        Effect.gen(function* () {
          const chat = yield* Chat.empty;
          const first = yield* chat.generateText({ prompt: "Check A1", toolkit: Prices });
          return first.text;
        }).pipe(throughAgent({ agent: Writer }), Effect.provide(handlers)),
      ),
    );
    const testOutside = yield* testWorkflow(outside, {
      input: null,
      agent: (ask) => Effect.map(ask.tools?.[0]?.call({ sku: "A1" }) ?? Effect.succeed({ text: "none", isError: true }), ({ text }) => `Got: ${text}`),
    });
    expect(testOutside.state()).toEqual({ status: "finished", value: "Got: 12 euros" });
  }));

  it.effect("provides LanguageModel via the agentModel Layer and maps both Factorify and third-party AiErrors in steps", () => Effect.gen(function* () {
    const layered = workflow("w", options, () =>
      step(
        "ask",
        { needs: [Writer] },
        Effect.gen(function* () {
          const model = yield* Layer.build(agentModel({ agent: Writer }));
          return yield* Effect.map(LanguageModel.generateText({ prompt: "Name a river" }), ({ text }) => text).pipe(Effect.provide(model));
        }),
      ),
    );
    const ok = yield* testWorkflow(layered, { input: null, agent: { writer: "The Aire" } });
    expect(ok.state()).toEqual({ status: "finished", value: "The Aire" });

    // A step failing through agentModel preserves the Factorify StepError signature
    const rateLimited = yield* testWorkflow(layered, {
      input: null,
      agent: () => new StepError({ signature: "provider_rate_limit_claude", message: "No room", retryable: true }),
    });
    expect(rateLimited.state()).toMatchObject({ status: "failed", error: { signature: "provider_rate_limit_claude", message: "No room" } });

    // Any third-party effect/ai LanguageModel layer plugs straight into an effect/workflow layer
    const ExternalWorkflow = Workflow.make("ext", { payload: {}, success: Schema.String, error: StepFailed, idempotencyKey: () => "" });
    const ExternalModel = Layer.effect(
      LanguageModel.LanguageModel,
      LanguageModel.make({
        generateText: () => Effect.succeed([{ type: "text", text: "From external provider" }]),
        streamText: () => Stream.empty,
      }),
    );
    const ExternalLive = ExternalWorkflow.toLayer(
      Effect.fnUntraced(function* () {
        const model = yield* LanguageModel.LanguageModel;
        return yield* step("ext", Effect.map(model.generateText({ prompt: "Hello" }), ({ text }) => text));
      }),
    );
    const extFactory = defineFactory({ workflow: ExternalWorkflow, layer: ExternalLive.pipe(Layer.provide(ExternalModel)) });
    expect((yield* testWorkflow(extFactory.workflow, { input: {} })).state()).toEqual({ status: "finished", value: "From external provider" });

    const FailingExternalModel = Layer.effect(
      LanguageModel.LanguageModel,
      LanguageModel.make({
        generateText: () => Effect.fail(AiError.make({ module: "External", method: "generateText", reason: new AiError.RateLimitError({}) })),
        streamText: () => Stream.empty,
      }),
    );
    const failingFactory = defineFactory({ workflow: ExternalWorkflow, layer: ExternalLive.pipe(Layer.provide(FailingExternalModel)) });
    expect((yield* testWorkflow(failingFactory.workflow, { input: {} })).state()).toMatchObject({
      status: "failed",
      error: { signature: "language_model_failed" },
    });
  }));

  it.effect("carries AgentThread across turns via agentThread(response) and adapts prompt/toolkit per fallback", () => Effect.gen(function* () {
    const Look = Tool.make("look", { description: "Looks", success: Schema.String });
    const Eyes = Toolkit.make(Look);
    const handlers = yield* Eyes.toHandlers({ look: () => Effect.succeed("seen") });
    const threads: Array<AgentThread | undefined> = [];

    const w = workflow("w", options, () =>
      step(
        "draw",
        { needs: [Writer] },
        Effect.gen(function* () {
          const first = yield* throughAgent({ agent: Writer })((who) =>
            who.instanceId === "claude-home"
              ? Effect.map(LanguageModel.generateText({ prompt: "No tools needed" }), (reply) => ({ text: reply.text, thread: agentThread(reply) }))
              : Effect.map(LanguageModel.generateText({ prompt: "Use look", toolkit: Eyes }), (reply) => ({ text: reply.text, thread: agentThread(reply) })),
          );
          const { thread } = first;
          threads.push(thread);
          if (thread === undefined) return "no-thread";
          const second = yield* LanguageModel.generateText({ prompt: "Follow up" }).pipe(throughAgent({ thread }));
          threads.push(agentThread(second));
          return `${first.text} -> ${second.text}`;
        }).pipe(Effect.provide(handlers)),
      ),
    );
    const test = yield* testWorkflow(w, {
      input: null,
      agent: (ask) =>
        ask.instanceId === "claude"
          ? new StepError({ signature: "provider_rate_limit_claude", message: "No room", retryable: true })
          : `By ${ask.instanceId} (${ask.tools?.length ?? 0} tools)`,
    });
    expect(test.state()).toEqual({ status: "finished", value: "By claude-home (0 tools) -> By claude-home (0 tools)" });
    expect(test.asked().map(({ instanceId, tools = [] }) => [instanceId, tools.length])).toEqual([
      ["claude", 1],
      ["claude-home", 0],
      ["claude-home", 0],
    ]);
    expect(threads[0]).toMatchObject({ instanceId: "claude-home", standsInFor: { instanceId: "claude", because: "provider_rate_limit_claude" } });
    expect(threads[1]?.sessionId).toBe(threads[0]?.sessionId);
  }));

  it.effect("attaches an effect/ai Toolkit directly to an Agent, lists its tool names on the plugin, and rejects duplicate tool names", () => Effect.gen(function* () {
    const Count = Tool.make("count_films", { description: "Counts films", success: Schema.String });
    const KeeperTools = Toolkit.make(Count);
    const Keeper = Agent("keeper", { instanceId: "claude", toolkit: KeeperTools, handlers: { count_films: () => Effect.succeed("3") } });

    const plugin = definePlugin({
      id: "demo",
      factories: [defineFactory({ id: "demo-f", workflow: workflow("demo-f", { version: 1, input: Schema.Null, agents: [Keeper] }, () => Effect.succeed("ok")) })],
    });
    expect(plugin.factories[0]?.agents).toEqual([{ name: "keeper", instanceId: "claude", tools: ["count_films"] }]);

    const w = workflow("w", options, () =>
      step("ask", { needs: [Keeper] }, Effect.map(LanguageModel.generateText({ prompt: "How many?" }), ({ text }) => text).pipe(throughAgent({ agent: Keeper }))),
    );
    const ok = yield* testWorkflow(w, {
      input: null,
      agent: (ask) => Effect.map(ask.tools?.[0]?.call({}) ?? Effect.succeed({ text: "none", isError: true }), ({ text }) => text),
    });
    expect(ok.state()).toEqual({ status: "finished", value: "3" });

    // Passing the same tool name again in the request toolkit is refused before asking the agent
    const dupHandlers = yield* KeeperTools.toHandlers({ count_films: () => Effect.succeed("4") });
    const dup = workflow("w", options, () =>
      step(
        "ask",
        { needs: [Keeper] },
        Effect.map(LanguageModel.generateText({ prompt: "How many?", toolkit: KeeperTools }), ({ text }) => text).pipe(
          Effect.provide(dupHandlers),
          throughAgent({ agent: Keeper }),
        ),
      ),
    );
    const refused = yield* testWorkflow(dup, { input: null, agent: { keeper: "ok" } });
    expect(refused.state()).toMatchObject({ status: "failed", error: { signature: "tool_malformed" } });
    expect(refused.asked()).toHaveLength(0);
  }));
});
