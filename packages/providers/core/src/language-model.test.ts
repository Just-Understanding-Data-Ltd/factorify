import { describe, expect, it } from "@effect/vitest";
import { Context, Effect, FileSystem, Schema, Stream } from "effect";
import { AiError, Chat, LanguageModel, Tool, Toolkit } from "effect/ai";
import type { AgentProvider, TurnFailureReason, TurnRequest, TurnResult } from "./contract";
import { turnFailure } from "./failure";
import { languageModelOf, type ModelTurn, turnToolsOf } from "./language-model";
import { messageEvent } from "./stream-line";

const TURN: ModelTurn = { model: "a-model", workspacePath: "/work", setup: {}, host: { env: {}, home: "/home", isolatedHome: "/isolated" } };

/** An agent that answers each turn with what `answer` makes of it, and keeps what it was asked. */
const agentThat = (answer: (request: TurnRequest) => Effect.Effect<TurnResult, ReturnType<typeof turnFailure>>, resume = false) => {
  const asked: Array<TurnRequest> = [];
  const provider: AgentProvider = {
    info: { id: "an-agent", displayName: "An agent", protocol: "an-agent-rpc", defaultModel: "a-model" },
    capabilities: { resume, fork: false },
    missingSetup: () => undefined,
    isPresent: () => Effect.succeed(true),
    models: () => Effect.succeed([]),
    runTurn: (request) => Effect.suspend(() => (asked.push(request), answer(request))),
  };
  return { provider, asked, last: () => asked.at(-1) ?? expect.unreachable("it should have been asked") };
};
const saying = (text: string, more: Partial<TurnResult> = {}, resume = false) => agentThat(() => Effect.succeed({ text, ...more }), resume);
const failing = (reason: TurnFailureReason, message = "It went wrong") => agentThat(() => Effect.fail(turnFailure(reason, message, { said: "Half an answer", exitCode: 3 })));

/** Ask an agent through effect/ai. */
const through = <A, E>(provider: AgentProvider, ask: Effect.Effect<A, E, LanguageModel.LanguageModel>, turn: ModelTurn = TURN) =>
  Effect.flatMap(languageModelOf(provider, turn), (model) => Effect.provideService(ask, LanguageModel.LanguageModel, model));

class Stock extends Context.Service<Stock, Record<string, number>>()("@factorify/provider-core/language-model.test/Stock") {}
const LookUp = Tool.make("LookUp", {
  description: "Looks up what a thing costs",
  parameters: Schema.Struct({ sku: Schema.String }),
  success: Schema.Struct({ sku: Schema.String, pence: Schema.Number }),
  dependencies: [Stock],
});
const Order = Tool.make("Order", { description: "Orders a thing", parameters: Schema.Struct({ sku: Schema.String }), success: Schema.String, failure: Schema.String });
const Prices = Toolkit.make(LookUp, Order);

const City = Schema.Struct({ city: Schema.String, people: Schema.Number });

describe("an agent as a language model of effect/ai", () => {
  it.effect("answers a prompt with the agent's text, the model that answered and what it used", () => Effect.gen(function* () {
    const { provider, last } = saying("Hello there", {
      nativeSessionId: "conv-1",
      model: "a-model-2026",
      costMillicents: 120,
      tokens: { input: 1000, cacheRead: 200, cacheWrite: 50, output: 15 },
    });
    const response = yield* through(provider, LanguageModel.generateText({ prompt: "Say hello" }));
    expect(response.text).toBe("Hello there");
    expect(response.finishReason).toBe("stop");
    expect(response.usage).toMatchObject({ inputTokens: { uncached: 1000, cacheRead: 200, cacheWrite: 50, total: 1250 }, outputTokens: { total: 15 } });
    expect(response.content).toContainEqual(expect.objectContaining({ type: "response-metadata", id: "conv-1", modelId: "a-model-2026" }));
    expect(response.content).toContainEqual(expect.objectContaining({ type: "finish", metadata: { "an-agent": { costMillicents: 120 } } }));
    expect(last()).toMatchObject({ prompt: "Say hello", model: "a-model", workspacePath: "/work", history: [] });
    expect(last().turnId).toMatch(/./);
  }));

  it.effect("leaves out what the agent did not count", () => Effect.gen(function* () {
    const response = yield* through(saying("Hello there").provider, LanguageModel.generateText({ prompt: "Say hello" }));
    expect(response.usage.inputTokens.total).toBeUndefined();
    expect(response.usage.outputTokens.total).toBeUndefined();
  }));

  it.effect("gives each turn a name of its own, and the turn's settings, tools and conversation to the agent", () => Effect.gen(function* () {
    const { provider, asked } = saying("Hello there", {}, true);
    const tool = { name: "look_up", description: "Looks up", inputSchema: { type: "object" }, call: () => Effect.succeed({ text: "12", isError: false }) };
    const turn: ModelTurn = { ...TURN, reasoning: "high", options: { fast: true }, tools: [tool], conversation: { nativeSessionId: "conv-1" } };
    const ask = LanguageModel.generateText({ prompt: "Say hello" });
    yield* through(provider, Effect.andThen(ask, ask), turn);
    expect(asked).toHaveLength(2);
    expect(asked[0]).toMatchObject({ reasoning: "high", options: { fast: true }, tools: [tool], conversation: { nativeSessionId: "conv-1" }, prompt: "Say hello" });
    expect(asked[0]?.turnId).not.toBe(asked[1]?.turnId);
  }));

  it.effect("puts what the system says before the question, and what was said before as the agent's history", () => Effect.gen(function* () {
    const prompt = [
      { role: "system" as const, content: "You are terse." },
      { role: "user" as const, content: "An earlier question" },
      { role: "assistant" as const, content: [{ type: "text" as const, text: "An earlier answer" }] },
      { role: "user" as const, content: [{ type: "text" as const, text: "And now?" }] },
    ];
    const history = [
      { role: "user", content: "An earlier question" },
      { role: "assistant", content: "An earlier answer" },
    ];
    const kept = saying("Now this");
    yield* through(kept.provider, LanguageModel.generateText({ prompt }));
    expect(kept.last()).toMatchObject({ prompt: "You are terse.\n\nAnd now?", history });

    // An agent that keeps its own conversations does not read the history, so it is told of it in the question.
    const resuming = saying("Now this", {}, true);
    yield* through(resuming.provider, LanguageModel.generateText({ prompt }));
    expect(resuming.last().prompt).toContain("<your-answer>\nAn earlier answer\n</your-answer>");
    expect(resuming.last().prompt).toMatch(/You are terse\.\n\nAnd now\?$/);
  }));

  it.effect("refuses a prompt that does not end with a question", () => Effect.gen(function* () {
    const { provider, asked } = saying("Hello there");
    const error = yield* Effect.flip(through(provider, LanguageModel.generateText({ prompt: [{ role: "assistant" as const, content: "An answer" }] })));
    expect(error.reason._tag).toBe("InvalidRequestError");
    expect(asked).toHaveLength(0);
  }));

  it.effect("puts a picture or a file of the prompt in the folder of the turn, and tells the agent where it is", () => Effect.gen(function* () {
    const { provider, last } = saying("A bar chart");
    const written = new Map<string, Uint8Array>();
    const made: Array<string> = [];
    const files = FileSystem.makeNoop({
      makeDirectory: (path) => Effect.sync(() => void made.push(path)),
      writeFile: (path, data) => Effect.sync(() => void written.set(path, data)),
    });
    const content = [
      { type: "text" as const, text: "What does this show?" },
      { type: "file" as const, mediaType: "image/png", fileName: "my chart.png", data: new Uint8Array([1, 2, 3]) },
      { type: "file" as const, mediaType: "application/pdf", data: "aGk=" },
      { type: "file" as const, mediaType: "image/jpeg", data: new URL("https://example.com/a.jpg") },
    ];
    const ask = LanguageModel.generateText({ prompt: [{ role: "user" as const, content }] });
    yield* Effect.provideService(through(provider, ask), FileSystem.FileSystem, files);

    const [chart, pdf] = [...written.keys()];
    expect(chart).toMatch(/^\/work\/attached\/[0-9a-f]{8}-my_chart\.png$/);
    expect(pdf).toMatch(/^\/work\/attached\/[0-9a-f]{8}-file\.pdf$/);
    expect(written.get(chart ?? "")).toEqual(new Uint8Array([1, 2, 3]));
    expect(new TextDecoder().decode(written.get(pdf ?? ""))).toBe("hi");
    expect(made).toContain("/work/attached");
    const { prompt } = last();
    expect(prompt).toMatch(/^What does this show\?/);
    expect(prompt).toContain(`"${chart?.replace("/work/", "")}" (image/png)`);
    expect(prompt).toContain(`"${pdf?.replace("/work/", "")}" (application/pdf)`);
    expect(prompt).toContain("https://example.com/a.jpg (image/jpeg)");
  }));

  it.effect("refuses a file when there is nowhere to put it, or when it is not base64", () => Effect.gen(function* () {
    const { provider, asked } = saying("Hello there");
    const withFile = (data: string | Uint8Array) => LanguageModel.generateText({ prompt: [{ role: "user" as const, content: [{ type: "file" as const, mediaType: "image/png", data }] }] });
    const nowhere = yield* Effect.flip(through(provider, withFile(new Uint8Array([1]))));
    expect(nowhere.reason).toMatchObject({ _tag: "InvalidRequestError", parameter: "prompt" });
    expect(nowhere.message).toContain("FileSystem");
    const garbled = yield* Effect.flip(Effect.provideService(through(provider, withFile("not base64!")), FileSystem.FileSystem, FileSystem.makeNoop({})));
    expect(garbled.reason).toMatchObject({ _tag: "InvalidRequestError", parameter: "prompt" });
    expect(asked).toHaveLength(0);
  }));

  it.effect("refuses a toolkit whose handlers are not in the Effect context", () => Effect.gen(function* () {
    const { provider, asked } = saying("Hello there");
    const ask = LanguageModel.generateText({ prompt: "How much?", toolkit: Toolkit.make(LookUp), disableToolCallResolution: true });
    const error = yield* Effect.flip(through(provider, ask));
    expect(error.reason).toMatchObject({ _tag: "InvalidRequestError", parameter: "toolkit" });
    expect(error.message).toContain("toLayer");
    expect(asked).toHaveLength(0);
  }));

  it.effect("runs a toolkit passed directly to generateText, generateObject, and Chat from Effect context", () => Effect.gen(function* () {
    const calling = (inputs: Record<string, Schema.Json>, answer?: string) =>
      agentThat(({ tools = [] }) =>
        Effect.map(Effect.forEach(tools, (tool) => tool.call(inputs[tool.name] ?? {})), (answers) => ({ text: answer ?? JSON.stringify(answers) })),
      );
    const handlers = yield* Prices.toHandlers({
      LookUp: ({ sku }) => Effect.map(Stock, (stock) => ({ sku, pence: stock[sku] ?? 0 })),
      Order: ({ sku }) => Effect.fail(`${sku} is sold out`),
    });

    const textRun = calling({ LookUp: { sku: "A-1" }, Order: { sku: "A-1" } });
    const textResponse = yield* through(
      textRun.provider,
      LanguageModel.generateText({ prompt: "How much?", toolkit: Prices }).pipe(Effect.provide(handlers), Effect.provideService(Stock, { "A-1": 250 })),
    );
    expect(textResponse.text).toBe(JSON.stringify([{ text: '{"sku":"A-1","pence":250}', isError: false }, { text: "A-1 is sold out", isError: true }]));
    expect(textRun.last().tools?.map(({ name }) => name)).toEqual(["LookUp", "Order"]);

    const oneOfRun = calling({ LookUp: { sku: "A-1" } }, '{"city":"Leeds","people":800000}');
    const objectResponse = yield* through(
      oneOfRun.provider,
      LanguageModel.generateObject({ prompt: "Which city?", schema: City, toolkit: Prices, toolChoice: { oneOf: ["LookUp"] } }).pipe(
        Effect.provide(handlers),
        Effect.provideService(Stock, { "A-1": 250 }),
      ),
    );
    expect(objectResponse.value).toEqual({ city: "Leeds", people: 800000 });
    expect(oneOfRun.last().tools?.map(({ name }) => name)).toEqual(["LookUp"]);

    const noneRun = calling({});
    yield* through(
      noneRun.provider,
      LanguageModel.generateText({ prompt: "No tools", toolkit: Prices, toolChoice: "none" }).pipe(Effect.provide(handlers), Effect.provideService(Stock, { "A-1": 250 })),
    );
    expect(noneRun.last().tools).toBeUndefined();

    const chatRun = calling({ LookUp: { sku: "A-1" } }, "It costs 250p");
    const chatAsk = Effect.gen(function* () {
      const chat = yield* Chat.empty;
      const first = yield* chat.generateText({ prompt: "How much?", toolkit: Prices });
      return first.text;
    }).pipe(Effect.provide(handlers), Effect.provideService(Stock, { "A-1": 250 }));
    const chatReply = yield* through(chatRun.provider, chatAsk);
    expect(chatReply).toBe("It costs 250p");
    expect(chatRun.last().tools?.map(({ name }) => name)).toEqual(["LookUp", "Order"]);
  }));

  it.effect("tells the agent when a tool crashes or interrupts, and releases scoped tool resources", () => Effect.gen(function* () {
    const released: Array<string> = [];
    const Crashes = Tool.make("crashes", { description: "Crashes", success: Schema.String });
    const Stops = Tool.make("stops", { description: "Stops", success: Schema.String });
    const Scoped = Tool.make("scoped", { description: "Scoped", success: Schema.String });
    const Broken = Toolkit.make(Crashes, Stops, Scoped);
    const handlers = yield* Broken.toHandlers({
      crashes: () => Effect.die("Out of paper"),
      stops: () => Effect.interrupt,
      scoped: () =>
        Effect.gen(function* () {
          yield* Effect.addFinalizer(() => Effect.sync(() => void released.push("done")));
          return "ok";
        }).pipe(Effect.scoped),
    });
    const run = agentThat(({ tools = [] }) =>
      Effect.map(Effect.forEach(tools, (tool) => tool.call({})), (answers) => ({ text: JSON.stringify(answers) })),
    );
    const response = yield* through(
      run.provider,
      LanguageModel.generateText({ prompt: "Run all", toolkit: Broken }).pipe(Effect.provide(handlers)),
    );
    const parsed = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.Struct({ text: Schema.String, isError: Schema.Boolean }))))(response.text);
    expect(parsed.map(({ isError }) => isError)).toEqual([true, true, false]);
    expect(parsed[0]?.text).toContain("Out of paper");
    expect(parsed[2]?.text).toBe("ok");
    expect(released).toEqual(["done"]);
  }));

  it.effect("skips an unrelated bracketed footnote before the JSON object in generateObject", () => Effect.gen(function* () {
    const { provider } = saying('See [1] for context:\n{"city":"Leeds","people":800000}');
    const response = yield* through(provider, LanguageModel.generateObject({ prompt: "Name a city", schema: City }));
    expect(response.value).toEqual({ city: "Leeds", people: 800000 });
  }));

  it.effect("lends an agent the tools of a toolkit of effect/ai, which it calls within its turn", () => Effect.gen(function* () {
    // An agent that calls each tool it was lent, with what `inputs` says, and answers with what came back.
    const calling = (inputs: Record<string, Schema.Json>) =>
      agentThat(({ tools = [] }) =>
        Effect.map(Effect.forEach(tools, (tool) => tool.call(inputs[tool.name] ?? {})), (answers) => ({ text: JSON.stringify(answers) })),
      );
    const handlers = yield* Prices.toHandlers({
      LookUp: ({ sku }) => Effect.map(Stock, (stock) => ({ sku, pence: stock[sku] ?? 0 })),
      Order: ({ sku }) => Effect.fail(`${sku} is sold out`),
    });
    const asked = (inputs: Record<string, Schema.Json>) =>
      Effect.gen(function* () {
        const { provider, last } = calling(inputs);
        const tools = yield* turnToolsOf(yield* Prices);
        const { text } = yield* through(provider, LanguageModel.generateText({ prompt: "How much?" }), { ...TURN, tools });
        return { text, lent: last().tools ?? [] };
      }).pipe(Effect.provide(handlers), Effect.provideService(Stock, { "A-1": 250 }));

    const { text, lent } = yield* asked({ LookUp: { sku: "A-1" }, Order: { sku: "A-1" } });
    expect(lent.map(({ name, description }) => [name, description])).toEqual([["LookUp", "Looks up what a thing costs"], ["Order", "Orders a thing"]]);
    expect(lent[0]?.inputSchema).toMatchObject({ type: "object", properties: { sku: { type: "string" } }, required: ["sku"] });
    // What a tool gives is told as it encodes it, and what goes wrong in one is for the agent to read.
    expect(text).toBe(JSON.stringify([{ text: '{"sku":"A-1","pence":250}', isError: false }, { text: "A-1 is sold out", isError: true }]));

    const wrong = yield* asked({ LookUp: { sku: 7 }, Order: { sku: "A-1" } });
    expect(wrong.text).toContain('"isError":true');
    expect(wrong.text).toContain("sku");
  }));

  it.effect("has an object by its schema: the agent is told the schema and held to it, and the JSON is found in what it says", () => Effect.gen(function* () {
    const { provider, last } = saying('Here it is:\n```json\n{"city":"Leeds","people":800000}\n```');
    const response = yield* through(provider, LanguageModel.generateObject({ prompt: "Name a city", schema: City }));
    expect(response.value).toEqual({ city: "Leeds", people: 800000 });
    expect(last().prompt).toMatch(/^Name a city\n\nAnswer only with JSON that fits this JSON Schema:\n\{/);
    expect(last().answerSchema).toMatchObject({ type: "object", properties: { city: { type: "string" } }, required: ["city", "people"] });
  }));

  it.effect("fails an object that does not fit as effect/ai does, with what the agent said", () => Effect.gen(function* () {
    const error = yield* Effect.flip(through(saying('{"city":"Leeds"}').provider, LanguageModel.generateObject({ prompt: "Name a city", schema: City })));
    expect(error.reason).toMatchObject({ _tag: "StructuredOutputError", responseText: '{"city":"Leeds"}' });
  }));

  it.effect.each([
    ["rate_limited", "RateLimitError", true],
    ["signed_out", "AuthenticationError", false],
    ["refused", "ContentPolicyError", false],
    ["unsupported", "InvalidRequestError", false],
    ["crashed", "InternalProviderError", true],
    ["timed_out", "InternalProviderError", true],
    ["interrupted", "InternalProviderError", true],
    ["failed", "UnknownError", false],
  ] as const)("tells a turn that %s as %s", ([reason, tag, isRetryable]) => Effect.gen(function* () {
    const error = yield* Effect.flip(through(failing(reason).provider, LanguageModel.generateText({ prompt: "Say hello" })));
    expect(AiError.isAiError(error)).toBe(true);
    expect(error).toMatchObject({ module: "An agent", method: "generateText", isRetryable });
    expect(error.reason._tag).toBe(tag);
    // What the turn's failure said is kept, for a caller that knows agents.
    expect(error.reason).toMatchObject({ metadata: { "an-agent": { reason, message: "It went wrong", retryable: isRetryable, said: "Half an answer", exitCode: 3 } } });
  }));

  it.effect("streams what the agent says as it says it, and then how the turn ended", () => Effect.gen(function* () {
    const { provider } = agentThat((request) =>
      Effect.sync(() => {
        for (const delta of ["Hello", " there"]) request.onOutput({ assistantDelta: delta, events: [messageEvent(request.turnId, delta, { append: true })] });
        return { text: "Hello there", nativeSessionId: "conv-1" };
      }),
    );
    const outputs: Array<string> = [];
    const turn: ModelTurn = { ...TURN, onOutput: ({ assistantDelta }) => outputs.push(assistantDelta ?? "") };
    const parts = yield* through(provider, Stream.runCollect(LanguageModel.streamText({ prompt: "Say hello" })), turn);
    expect(parts.map(({ type }) => type)).toEqual(["text-start", "text-delta", "text-delta", "text-end", "response-metadata", "finish"]);
    expect(parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : []))).toEqual(["Hello", " there"]);
    // Whoever lent the turn still hears everything.
    expect(outputs).toEqual(["Hello", " there"]);
  }));

  it.effect("streams the whole answer of an agent that says it only at the end, and a failure as one", () => Effect.gen(function* () {
    const parts = yield* through(saying("Hello there").provider, Stream.runCollect(LanguageModel.streamText({ prompt: "Say hello" })));
    expect(parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : []))).toEqual(["Hello there"]);
    const error = yield* Effect.flip(through(failing("rate_limited").provider, Stream.runCollect(LanguageModel.streamText({ prompt: "Say hello" }))));
    expect(error).toMatchObject({ method: "streamText", reason: { _tag: "RateLimitError" } });
  }));
});
