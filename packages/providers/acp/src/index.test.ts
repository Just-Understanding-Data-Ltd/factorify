import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "@effect/vitest";
import { acpSetting, acpStandIn, ANSWER, describeProvider, failureOf, GIVEN_TOOL, type RequestChanges, type SessionConfigOption, type SessionUpdate, type ToolCallUpdate, tryTurn } from "@factorify/provider-testing";
import { boundedTurn, type TurnTool } from "@factorify/provider-core";
import { Effect, Fiber, Option, Schema } from "effect";
import { type AcpAgent, acpProvider } from "./index";

const decodeAsked = Schema.decodeUnknownOption(Schema.Struct({ example: Schema.Struct({ server: Schema.String, tool: Schema.String }) }));
/** How this agent says which tool it asks leave for. */
const about = (server: string, tool: string) => ({ _meta: { example: { server, tool } } });

const agent: AcpAgent = {
  info: { id: "example", displayName: "Example", protocol: "example-acp", defaultModel: "auto" },
  bin: "example",
  args: ["acp"],
  tools: { by: "session", asked: (meta) => Option.getOrUndefined(decodeAsked(meta))?.example },
  homeVariable: undefined,
  safeguards: [],
  signIn: { hosts: [], command: "example login", status: () => Effect.succeed({ oauthStatus: "unknown", oauthAccount: null }) },
};
const provider = acpProvider(agent);
type Plan = Parameters<typeof acpStandIn>[0];
/** What the agent does that the protocol does not have. */
type Odd = Parameters<typeof acpStandIn>[1];

const standIn = (plan: Plan = {}, odd?: Odd) => acpStandIn({ toolAsk: { toolCall: { title: "Look up a price" }, ...about("factorify", GIVEN_TOOL.name) }, ...plan }, odd);
const turn = (plan: Plan, changes?: RequestChanges, odd?: Odd) => tryTurn(provider, standIn(plan, odd), "answers", changes);
const endOf = (plan: Plan, changes?: RequestChanges) => Effect.flatMap(turn(plan, changes), ({ run }) => run());
const say = (text: string, messageId?: string): SessionUpdate => ({ sessionUpdate: "agent_message_chunk", ...(messageId ? { messageId } : {}), content: { type: "text", text } });
const cost = (amount: number): SessionUpdate => ({ sessionUpdate: "usage_update", used: 100, size: 1000, cost: { amount, currency: "USD" } });

describeProvider(provider, standIn(), acpSetting);

const OPTIONS = (["allow_once", "allow_always", "reject_once"] as const).map((kind) => ({ optionId: `id-${kind}`, name: kind, kind }));
const leave = (toolCall: ToolCallUpdate, besides: Partial<ReturnType<typeof about>> & { readonly options?: typeof OPTIONS } = {}) => ({
  method: "session/request_permission" as const,
  params: { toolCall: { title: "x", ...toolCall }, options: OPTIONS, ...besides },
});
/** What it was told of each thing it asked, by the option that was chosen. */
const chosen = (seen: string): ReadonlyArray<string | undefined> =>
  [...seen.matchAll(/"id":"ask-\d+","result":\{"outcome":\{"outcome":"\w+"(?:,"optionId":"id-(\w+)")?/g)].map(([, option]) => option);

// Each test starts several programs, which takes long on a busy machine.
describe("an agent that speaks the Agent Client Protocol", { timeout: 30_000 }, () => {
  it.live("is answered at once when it asks for leave, and is not lent our own view of the files", () => Effect.gen(function* () {
    const trial = yield* turn({
      asks: [
        leave({ toolCallId: "a", kind: "read", locations: [{ path: "notes.md" }] }),
        leave({ toolCallId: "b", kind: "execute" }),
        leave({ toolCallId: "c", kind: "execute" }, { options: [] }),
        { method: "fs/read_text_file", params: { path: "/etc/hosts" } },
      ],
    });
    writeFileSync(join(trial.workspacePath, "notes.md"), "mine");
    expect(yield* trial.run()).toMatchObject({ _tag: "Success" });
    expect(chosen(trial.seen())).toEqual(["allow_once", "reject_once", undefined]);
    expect(trial.seen()).toMatch(/"id":"ask-3","error":\{"code":-32601/);
  }));

  it.live("can be lent tools by message, all in one conversation, and does not answer with what it said before", () => Effect.gen(function* () {
    const byMessage = acpProvider({ ...agent, tools: { by: "messages" } });
    const lent = (answer: string) => Effect.gen(function* () {
      let calls = 0;
      const tool: TurnTool = { name: GIVEN_TOOL.name, description: "", inputSchema: { type: "object" }, call: () => Effect.sync(() => ({ text: answer, isError: (calls += 1) > 1 })) };
      const trial = yield* tryTurn(byMessage, standIn(), "uses a tool", { tools: [tool] });
      const ended = yield* trial.run();
      expect(trial.seen().match(/"method":"session\/(?:new|prompt)"/g)).toEqual(['"method":"session/new"', '"method":"session/prompt"', '"method":"session/prompt"']);
      expect(trial.seen()).toContain('"mcpServers":[]');
      expect(calls).toBe(1);
      return ended;
    });
    expect(yield* lent("It costs 12 euros")).toMatchObject({ success: { text: "It costs 12 euros", nativeSessionId: "conv-new" } });
    // It says nothing to that, and what it said before was a call.
    expect(failureOf(yield* lent(""))).toMatchObject({ reason: "failed", message: "Example ended without an answer" });
  }));

  it.live("answers with its last message, not with what it said between its tools", () => Effect.gen(function* () {
    const tool: SessionUpdate = { sessionUpdate: "tool_call", toolCallId: "t1", title: "Look", kind: "read" };
    expect(yield* endOf({ updates: [say("Let me look. "), tool, say("Hello "), say("there")] })).toMatchObject({ success: { text: ANSWER } });
    expect(yield* endOf({ updates: [say("First.", "m1"), say(ANSWER, "m2")] })).toMatchObject({ success: { text: ANSWER } });
    // A tool that ends while it speaks does not start another answer.
    const ended: SessionUpdate = { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" };
    expect(yield* endOf({ updates: [tool, say("Hello "), ended, say("there")] })).toMatchObject({ success: { text: ANSWER } });
  }));

  // The protocol gives the cost of the whole conversation. Counted as it is, each turn of a long
  // one would be charged for all the turns before it.
  it.live("costs what the turn added to its conversation", () => Effect.gen(function* () {
    const updates = [say(ANSWER), cost(1.02)];
    expect(yield* endOf({ updates: [say(ANSWER), cost(0.02)] })).toMatchObject({ success: { costMillicents: 2_000 } });
    expect(yield* endOf({ updates }, { conversation: { nativeSessionId: "conv-1" } })).toMatchObject({
      success: { costMillicents: 2_000, nativeSessionId: "conv-1", usage: { usedTokens: 100, maxTokens: 1000 } },
    });
  }));

  it.live("fails a turn it cannot run as asked, rather than run another one", () => Effect.gen(function* () {
    const failsWith = (words: string, plan: Plan, changes?: RequestChanges) => Effect.gen(function* () {
      const trial = yield* turn(plan, changes);
      const { reason, message } = failureOf(yield* trial.run());
      expect(reason).toBe("failed");
      expect(message).toContain(words);
      expect(trial.seen()).not.toContain("session/prompt");
    });
    yield* failsWith("cannot continue a conversation", { capabilities: {} }, { conversation: { nativeSessionId: "conv-1" } });
    yield* failsWith("version 2", { protocolVersion: 2 });
    yield* failsWith("cannot use \"model-1\"", { models: {} }, { model: "example:model-1" });
  }));

  const level = { id: "effort", name: "Effort", category: "thought_level", type: "select" as const, currentValue: "low" };
  const choice = (value: string) => ({ value, name: value });

  it.live("does not run with a setting the agent took and did not keep, or cannot say it has", () => Effect.gen(function* () {
    const effort = { ...level, options: [choice("low"), choice("high")] };
    const unsupported = (plan: Plan, changes: RequestChanges) => Effect.gen(function* () {
      const trial = yield* turn(plan, changes);
      expect(yield* trial.run()).toMatchObject({ failure: { reason: "unsupported", retryable: false } });
      expect(trial.seen()).not.toContain("session/prompt");
    });
    yield* unsupported({ models: { m: [effort] }, stubborn: true }, { reasoning: "high" });
    yield* unsupported({ models: { m: [], n: [] }, stubborn: true }, { model: "n" });
    // Its answer to a change of model says nothing of the new one's settings.
    yield* unsupported({ models: { m: [effort], n: [effort] }, terse: true }, { model: "n", reasoning: "high" });
    expect(yield* endOf({ models: { m: [effort] }, terse: true }, { reasoning: "high" })).toMatchObject({ _tag: "Success" });
  }));

  it.live("never offers a setting that is one of its safeguards, whatever it is called", () => Effect.gen(function* () {
    const caution: SessionConfigOption = { id: "caution", name: "Caution", category: "model_config", type: "select", currentValue: "high", options: [choice("high"), choice("none")] };
    const careful = acpProvider({ ...agent, safeguards: [{ id: "caution", value: "high" }] });
    const trial = yield* tryTurn(careful, acpStandIn({ settings: [caution] }), "answers", { options: { caution: "none" } });
    expect(failureOf(yield* trial.run()).reason).toBe("unsupported");
    expect(trial.seen()).not.toContain('"value":"none"');
  }));

  it.live("reads grouped choices, and passes over a setting of a kind it does not know", () => Effect.gen(function* () {
    const grouped = { ...level, options: [{ group: "g", name: "G", options: [choice("low"), choice("high")] }, choice("max")] };
    const bare = { id: "effort", category: "thought_level", currentValue: 3, options: [{ value: "high", more: true }] };
    for (const setting of [grouped, bare]) {
      const configOptions = [{ id: "later", type: "slider", options: 7 }, { type: "nameless" }, 7, setting];
      const trial = yield* turn({ models: {} }, { reasoning: "high" }, { session: { configOptions } });
      expect(failureOf(yield* trial.run()).message).toContain("refused session/set_config_option");
      expect(trial.seen()).toContain(acpSetting("effort", "high"));
    }
  }));

  it.live("shows a call with what it was given and what came of it, and ends each thought when something else begins", () => Effect.gen(function* () {
    const thinks = (text: string): SessionUpdate => ({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } });
    const trial = yield* turn({
      updates: [
        thinks("Look "),
        thinks("first."),
        { sessionUpdate: "tool_call", toolCallId: "t1", title: "pnpm test", kind: "execute", rawInput: { command: "pnpm test" }, locations: [{ path: "/work/notes.md" }] },
        { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "failed", rawOutput: { exit: 1 } },
        thinks("Oh."),
        say(ANSWER),
      ],
    });
    yield* trial.run();
    const events = trial.outputs.flatMap(({ events }) => events).filter(({ itemType }) => itemType !== "message_delta");
    expect(events.map(({ itemId, status, detailText }) => [itemId, status, detailText])).toEqual([
      ["turn_1_think_1", "inProgress", "Look "],
      ["turn_1_think_1", "inProgress", "first."],
      ["turn_1_think_1", "completed", ""],
      ["turn_1_tool_t1", "inProgress", ""],
      ["turn_1_tool_t1", "failed", '{"exit":1}'],
      ["turn_1_think_2", "inProgress", "Oh."],
      ["turn_1_think_2", "completed", ""],
    ]);
    expect(events.at(-3)?.payloadJson).toBe(JSON.stringify({ input: { command: "pnpm test" }, filePath: "/work/notes.md" }));
    // It ends the thought without a word more, instead of taking the place of what was thought.
    expect(events.at(-1)?.appendDelta).toBe(true);
  }));

  // Agents add fields and kinds of their own, and leave out some they must send.
  it.live("hears an agent that does not quite keep to the protocol", () => Effect.gen(function* () {
    const trial = yield* turn({}, undefined, {
      capabilities: { loadSession: "yes", sessionCapabilities: 7, later: {} },
      updates: [
        { sessionUpdate: "later", content: { type: "text", text: "not this" } },
        { sessionUpdate: "agent_message_chunk", content: 7 },
        { sessionUpdate: "tool_call", toolCallId: "t1" },
        { sessionUpdate: "tool_call_update", toolCallId: "t1", kind: "later", status: "later", locations: 3, content: [{ type: "later" }, { path: "notes.md" }] },
        { sessionUpdate: "tool_call_update", status: "completed" },
        { sessionUpdate: "agent_message_chunk", messageId: 7, content: { text: ANSWER, later: 1 } },
        { sessionUpdate: "usage_update", used: 120.5 },
        { sessionUpdate: "usage_update", cost: { amount: 0.02, currency: "USD" } },
      ],
    });
    expect(yield* trial.run()).toMatchObject({ success: { text: ANSWER, costMillicents: 2_000, usage: { usedTokens: 120.5 } } });
    const tools = trial.outputs.flatMap(({ events }) => events).filter(({ itemId }) => itemId === "turn_1_tool_t1");
    expect(tools).toMatchObject([{ title: "Tool" }, { title: "later", status: "inProgress", detailText: "notes.md" }]);
    const stopped = yield* turn({}, undefined, { ends: { stopReason: "later" } });
    expect(failureOf(yield* stopped.run())).toMatchObject({ reason: "failed", message: "The agent stopped before it was done (later)", said: ANSWER });
  }));

  // Answering a log line with an error would put a message the agent never expects among its input.
  it.live("sends nothing in answer to output that is no message", () => Effect.gen(function* () {
    const trial = yield* turn({ garbled: true });
    expect(yield* trial.run()).toMatchObject({ _tag: "Success" });
    const sent = trial.seen().split("\n").filter((line) => line.includes('"jsonrpc"'));
    expect(sent.length).toBeGreaterThan(2);
    expect(sent.filter((line) => !line.includes('"method"'))).toEqual([]);
  }));

  it.live("judges a request for leave by all it knows of the tool, and by the last it was told", () => Effect.gen(function* () {
    const options = [{ optionId: "yes", kind: "allow_once" }, { optionId: "later", kind: "later" }, { optionId: "no", kind: "reject_once" }];
    const leave = (toolCall: object) => ({ method: "session/request_permission", params: { sessionId: 7, toolCall: { toolCallId: "t1", ...toolCall }, options } });
    const trial = yield* turn(
      { firstUpdates: [{ sessionUpdate: "tool_call", toolCallId: "t1", title: "Look", kind: "read", locations: [{ path: "notes.md" }] }] },
      undefined,
      // A kind we do not know is no reason to go by the one before it.
      { asks: [leave({}), leave({ kind: "later" }), { method: "session/request_permission", params: { toolCall: {} } }] },
    );
    writeFileSync(join(trial.workspacePath, "notes.md"), "mine");
    expect(yield* trial.run()).toMatchObject({ _tag: "Success" });
    expect(trial.seen()).toContain('"id":"ask-0","result":{"outcome":{"outcome":"selected","optionId":"yes"}}');
    expect(trial.seen()).toContain('"id":"ask-1","result":{"outcome":{"outcome":"selected","optionId":"no"}}');
    expect(trial.seen()).toContain('"id":"ask-2","result":{"outcome":{"outcome":"cancelled"}}');
  }));

  it.live("fails at once when its program ends before it has said anything", () => Effect.gen(function* () {
    const trial = yield* turn({}, { setup: { binaryPath: "/usr/bin/true" } });
    expect(yield* trial.run()).toMatchObject({ failure: { reason: "crashed", exitCode: 0 } });
  }));

  it.live("puts its model back once it has read the settings of each", () => Effect.gen(function* () {
    const trial = yield* turn({});
    const models = yield* provider.models(trial.instance);
    expect(models.map(({ id, isDefault }) => [id, isDefault])).toEqual([["model-a", true], ["model-b", undefined]]);
    const chosen = [...trial.seen().matchAll(/"configId":"model","value":"([^"]+)"/g)].map(([, model]) => model);
    expect(chosen).toEqual(["model-a", "model-b", "model-a"]);
  }));

  it.live("says why a turn stopped short, with what had been said", () => Effect.gen(function* () {
    expect(yield* endOf({ ends: { stopReason: "refusal" } })).toMatchObject({ failure: { reason: "refused", retryable: false, said: ANSWER } });
    expect(yield* endOf({ ends: { stopReason: "max_tokens" } })).toMatchObject({ failure: { reason: "failed", said: ANSWER } });
    expect(yield* endOf({ ends: { exitCode: 3, stderr: "out of memory" } })).toMatchObject({
      failure: { reason: "crashed", retryable: true, exitCode: 3, message: "out of memory", said: ANSWER, nativeSessionId: "conv-new" },
    });
  }));

  it.live("has the time to save its conversation when its turn failed", () => Effect.gen(function* () {
    const trial = yield* turn({ updates: [], ends: { error: { code: -32603, message: "Internal error" } } });
    expect(failureOf(yield* trial.run()).reason).toBe("failed");
    expect(trial.seen()).toContain("input closed");
  }));

  it.live("is asked to stop first, and made to when it does not", () => Effect.gen(function* () {
    const stop = (ends: "when cancelled" | "never") => Effect.gen(function* () {
      const trial = yield* turn({ ends });
      const given = new AbortController();
      const ended = yield* Effect.forkChild(Effect.flip(boundedTurn(trial.turn, { timeoutMs: 60_000, signal: given.signal })), { startImmediately: true });
      yield* Effect.promise(() => vi.waitFor(() => expect(trial.outputs.length).toBeGreaterThan(1), { timeout: 15_000 }));
      given.abort();
      expect((yield* Fiber.join(ended)).reason).toBe("interrupted");
      expect(trial.seen()).toContain('"session/cancel","params":{"sessionId":"conv-new"}');
      yield* Effect.promise(() => vi.waitFor(() => expect(trial.isRunning()).toBe(false), { timeout: 500 }));
    });
    yield* Effect.all([stop("when cancelled"), stop("never")], { concurrency: "unbounded" });
  }), 30_000);

  it.live("is signed out when it wants a sign-in that was never named", () => Effect.gen(function* () {
    expect(yield* endOf({ wantsAuthentication: true })).toMatchObject({ failure: { reason: "signed_out", retryable: false } });
  }));
});

describe("the tools of a turn, for an agent that speaks the Agent Client Protocol", { timeout: 30_000 }, () => {
  const tools: ReadonlyArray<TurnTool> = [
    { name: GIVEN_TOOL.name, description: "The price of a product", inputSchema: { type: "object" }, call: () => Effect.succeed({ text: "12 euros", isError: false }) },
  ];
  const using = (plan: Plan, changes?: RequestChanges) => tryTurn(provider, standIn(plan), "uses a tool", { tools, ...changes });

  // @spec INV-WF-057
  it.live("are at a server that it is told of when its conversation opens, whichever way that is, and in no other turn", () => Effect.gen(function* () {
    const conversation = { nativeSessionId: "conv-1" };
    const resumes = { loadSession: true, mcpCapabilities: { http: true }, sessionCapabilities: { resume: {} } };
    const ways: ReadonlyArray<readonly [string, Plan, RequestChanges]> = [["session/new", {}, {}], ["session/load", {}, { conversation }], ["session/resume", { capabilities: resumes }, { conversation }]];
    for (const [method, plan, changes] of ways) {
      const trial = yield* using(plan, changes);
      expect(yield* trial.run(), method).toMatchObject({ _tag: "Success", success: { text: "12 euros" } });
      const { url, token } = trial.toolServer?.() ?? expect.unreachable();
      const server = { type: "http", name: "factorify", url, headers: [{ name: "Authorization", value: `Bearer ${token}` }] };
      const opening = trial.seen().split("\n").filter((line) => line.includes(`"method":"${method}"`));
      expect(opening).toHaveLength(1);
      expect(opening[0]).toContain(`"mcpServers":${JSON.stringify([server])}`);
      const without = yield* turn(plan, changes);
      expect(yield* without.run()).toMatchObject({ _tag: "Success" });
      expect(without.seen()).toContain('"mcpServers":[]');
    }
  }));

  it.live("are the only ones it may call, and only while they are lent", () => Effect.gen(function* () {
    const title = "factorify: look_up_price";
    const asks = [
      leave({ toolCallId: "a", title }, about("factorify", "look_up_price")),
      leave({ toolCallId: "b", title }, about("factorify", "delete_everything")),
      leave({ toolCallId: "c", title }, about("elsewhere", "look_up_price")),
      // The words are for a person. A command can be worded like this too.
      leave({ toolCallId: "d", title, kind: "other" }),
      leave({ toolCallId: "e", title: "rm notes.md", kind: "execute" }),
    ];
    const trial = yield* using({ asks });
    expect(yield* trial.run()).toMatchObject({ _tag: "Success", success: { text: "12 euros" } });
    expect(chosen(trial.seen())).toEqual(["allow_once", "reject_once", "reject_once", "reject_once", "reject_once"]);
    const without = yield* turn({ asks });
    yield* without.run();
    expect(chosen(without.seen())).toEqual(asks.map(() => "reject_once"));
  }));

  // @spec INV-WF-056
  it.live("are refused before it is asked anything when it does not say that it takes them", () => Effect.gen(function* () {
    for (const capabilities of [{ loadSession: true }, { loadSession: true, mcpCapabilities: { sse: true } }]) {
      const trial = yield* using({ capabilities });
      const failure = failureOf(yield* trial.run());
      expect(failure).toMatchObject({ reason: "unsupported", retryable: false });
      expect(failure.message).toContain("Example");
      expect(trial.seen()).not.toContain("session/new");
      expect(yield* endOf({ capabilities })).toMatchObject({ _tag: "Success" });
    }
  }));

  it.live("are reached past a proxy, which would be given their token", () => Effect.gen(function* () {
    const env = { HTTP_PROXY: "http://proxy.test:8080", NO_PROXY: "intranet.test" };
    const trial = yield* using({}, { env });
    yield* trial.run();
    expect(trial.seen()).toContain('"NO_PROXY":"intranet.test,127.0.0.1"');
    expect(trial.seen()).not.toContain("FACTORIFY_TOOLS");
    const without = yield* turn({}, { env });
    yield* without.run();
    expect(without.seen()).toContain('"NO_PROXY":"intranet.test"');
  }));
});
