import { rmSync } from "node:fs";
import { join } from "node:path";
import type {
  ModelInfo,
  ModelUsage,
  SDKAssistantMessage,
  SDKControlGetUsageResponse,
  SDKMessage,
  SDKPartialAssistantMessage,
  SDKResultError,
  SDKResultSuccess,
  SDKSystemMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it, vi } from "@effect/vitest";
import type { ReasoningLevel, TokensByKind, TurnOutput, TurnRequest } from "@factorify/provider-core";
import {
  ANSWER,
  claudeStandIn,
  describeProvider,
  failureOf,
  fakeClaude,
  limitsOf,
  type RequestChanges,
  type Scene,
  SOMETHING_BROKE,
  type StandIn,
  tryTurn,
  turnRequest,
} from "@factorify/provider-testing";
import { Effect, Fiber, Result, Schema } from "effect";
import { TestClock } from "effect/testing";
import { claudeProvider } from "./index";
import { messageReader } from "./messages";

type Message = SDKAssistantMessage["message"];
type Block = Message["content"][number];
type Usage = SDKResultSuccess["usage"];

const place = { uuid: "00000000-0000-4000-8000-000000000001", session_id: "claude-uuid-1" } as const;
const usage: Usage = {
  input_tokens: 100,
  output_tokens: 20,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
  fallback_credit: null,
  inference_geo: "",
  iterations: [],
  output_tokens_details: { thinking_tokens: 0 },
  server_tool_use: { web_fetch_requests: 0, web_search_requests: 0 },
  service_tier: "standard",
  speed: "standard",
};
const init: SDKSystemMessage = {
  ...place,
  type: "system",
  subtype: "init",
  apiKeySource: "none",
  claude_code_version: "2.1.355",
  cwd: "/",
  tools: ["Read"],
  mcp_servers: [],
  model: "claude-sonnet-9",
  permissionMode: "dontAsk",
  slash_commands: [],
  output_style: "default",
  skills: [],
  plugins: [],
};
const assistant = (content: ReadonlyArray<Block>, more: Partial<Usage> = {}, parent: string | null = null): SDKAssistantMessage => ({
  ...place,
  type: "assistant",
  parent_tool_use_id: parent,
  message: {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-9",
    content: [...content],
    container: null,
    context_management: null,
    diagnostics: null,
    stop_details: null,
    stop_reason: null,
    stop_sequence: null,
    usage: { ...usage, ...more },
  },
});
const text = (said: string): Block => ({ type: "text", text: said, citations: null });
const thinking = (thought: string): Block => ({ type: "thinking", thinking: thought, signature: "s" });
const ls: Block = { type: "tool_use", id: "tool_1", name: "Bash", input: { command: "ls -la", opts: { all: [true] } } };

const lookUp: Block = { type: "tool_use", id: "tool_2", name: "mcp__factorify__look_up_price", input: { sku: "A1" } };

type ToolResult = Extract<Exclude<SDKUserMessage["message"]["content"], string>[number], { type: "tool_result" }>;
/** What came of a call. The program says it in the place of the user, as the model is told it. */
const told = (tool_use_id: string, content: ToolResult["content"], more: Pick<ToolResult, "is_error"> = {}, parent: string | null = null): SDKUserMessage => ({
  ...place,
  type: "user",
  parent_tool_use_id: parent,
  message: { role: "user", content: [{ type: "tool_result", tool_use_id, ...(content === undefined ? {} : { content }), ...more }] },
});

const spent = { duration_ms: 1, duration_api_ms: 1, num_turns: 1, stop_reason: null, total_cost_usd: 0, usage, modelUsage: {}, permission_denials: [] };
const result = (fields: Partial<SDKResultSuccess>): SDKResultSuccess => ({ ...place, ...spent, type: "result", subtype: "success", is_error: false, result: "", ...fields });
const brokeOff = (errors: ReadonlyArray<string>): SDKResultError => ({ ...place, ...spent, type: "result", subtype: "error_max_turns", is_error: true, errors: [...errors] });

type StreamEvent = SDKPartialAssistantMessage["event"];
const piece = (event: StreamEvent, parent: string | null = null): SDKPartialAssistantMessage => ({ ...place, type: "stream_event", event, parent_tool_use_id: parent });
const writes = (said: string, parent: string | null = null) => piece({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: said } }, parent);
const thinks = (thought: string) => piece({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: thought, estimated_tokens: null } });

const MODELS: ReadonlyArray<ModelInfo> = [
  { value: "sonnet", resolvedModel: "claude-sonnet-9", displayName: "Sonnet", description: "", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"] },
  { value: "opus", resolvedModel: "claude-opus-9", displayName: "Opus", description: "", supportsEffort: true, supportedEffortLevels: ["high", "xhigh", "max"] },
  { value: "haiku", displayName: "Haiku", description: "" },
];
const RECORDINGS: Parameters<typeof claudeStandIn>[0] = {
  answers: { lines: [init, writes("Hello "), writes("there"), assistant([text(ANSWER)]), result({ result: ANSWER, total_cost_usd: 0.0123 })] },
  "uses a tool": { lines: [init, assistant([lookUp]), told("tool_2", [{ type: "text", text: ANSWER }]), assistant([text(ANSWER)]), result({ result: ANSWER })] },
  fails: { lines: [init, brokeOff([SOMETHING_BROKE])], exitCode: 1 },
  "is rate limited": { lines: [init, result({ is_error: true, result: "Claude AI usage limit reached|1766300000" })] },
  "is signed out": { lines: [init, result({ is_error: true, result: "Not logged in \u00b7 Please run /login" })], exitCode: 1 },
};
const standIn = claudeStandIn(RECORDINGS, MODELS);

describeProvider(claudeProvider, standIn, (_id, value) => `"--effort","${String(value)}"`);

/** A program that prints these messages for its prompt and then does as the script says. */
const saying = (messages: ReadonlyArray<SDKMessage>, ...script: ReadonlyArray<string>) => (_scene: Scene, dir: string): StandIn =>
  fakeClaude(dir, ["cat > /dev/null", "cat << 'END'", ...messages.map((message) => JSON.stringify(message)), "END", ...script]);

const decodeStart = Schema.decodeSync(Schema.fromJsonString(Schema.Struct({ args: Schema.Array(Schema.String), env: Schema.Record(Schema.String, Schema.String) })));
/** What the program of a turn was started with, and what it was sent. */
const start = (changes: RequestChanges = {}) => Effect.gen(function* () {
  const trial = yield* tryTurn(claudeProvider, standIn, "answers", { prompt: "Go", ...changes });
  yield* trial.run();
  const [first = "", ...sent] = trial.seen().trim().split("\n");
  return { ...decodeStart(first), sent };
});

describe("Claude Code's program", { timeout: 30_000 }, () => {
  it.live("is started without the user's settings, hooks, commands and servers, and may do only what needs no permission", () => Effect.gen(function* () {
    const { args, sent } = yield* start({ model: "claude-cli:auto" });
    expect(args.join(" ")).toBe(
      "--output-format stream-json --verbose --input-format stream-json --model=sonnet --setting-sources= --strict-mcp-config " +
        '--permission-mode=dontAsk --include-partial-messages --disable-slash-commands --settings {"disableAllHooks":true}',
    );
    // The SDK would otherwise put an empty system prompt in the place of Claude Code's own.
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatch(/"request":\{"subtype":"initialize"\}/);
    expect(sent[1]).toContain('"text":"Go"');
  }));

  // @spec INV-WF-057
  it.live("is allowed the turn's tools and nothing more, and no argument holds their token", () => Effect.gen(function* () {
    const tool = (name: string) => ({ name, description: "", inputSchema: {}, call: () => Effect.succeed({ text: "", isError: false }) });
    const { args, env } = yield* start({ tools: [tool("look_up"), tool("note")] });
    const server = {
      type: "http",
      url: "${FACTORIFY_TOOLS_URL}",
      headers: { Authorization: "Bearer ${FACTORIFY_TOOLS_TOKEN}" },
      timeout: 86_400_000,
      alwaysLoad: true,
    };
    const { args: bare } = yield* start();
    expect(args.filter((arg) => !bare.includes(arg))).toEqual([
      "--allowedTools=mcp__factorify__look_up,mcp__factorify__note",
      "--mcp-config",
      JSON.stringify({ mcpServers: { factorify: server } }),
    ]);
    expect(env["FACTORIFY_TOOLS_TOKEN"]).toMatch(/.{40}/);
    expect(args.join(" ")).not.toContain(env["FACTORIFY_TOOLS_TOKEN"]);
    // It would otherwise answer without a tool that takes over two minutes.
    expect(env["CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS"]).toBe("0");
  }));

  it.live("is held to the schema of the answer, when it can read that", () => Effect.gen(function* () {
    const answerSchema = { type: "object", properties: { city: { type: "string" } }, required: ["city"], additionalProperties: false };
    const flags = (schema?: Schema.JsonObject) => Effect.map(start({ answerSchema: schema }), ({ args }) => args.join(" "));
    expect(yield* flags(answerSchema)).toContain(JSON.stringify(answerSchema));
    expect(yield* flags({ type: "array", items: { type: "string" } })).toBe(yield* flags());
  }));

  it.live("answers with what fits the schema, and not with what it says besides", () => Effect.gen(function* () {
    const trial = yield* tryTurn(claudeProvider, saying([init, result({ result: "There you are.", structured_output: { city: "Conwy" } })]), "answers");
    expect(yield* trial.run()).toMatchObject({ success: { text: '{"city":"Conwy"}' } });
  }));

  it.live("may be asked again when nothing it said fitted", () => Effect.gen(function* () {
    const gaveUp: SDKResultError = { ...brokeOff(["No answer fitted"]), subtype: "error_max_structured_output_retries" };
    const ended = (message: SDKMessage) => Effect.flatMap(tryTurn(claudeProvider, saying([init, message]), "answers"), (trial) => Effect.map(trial.run(), failureOf));
    expect(yield* ended(gaveUp)).toMatchObject({ reason: "failed", retryable: true, message: "No answer fitted", nativeSessionId: "claude-uuid-1" });
    expect(yield* ended(brokeOff(["Too many turns"]))).toMatchObject({ reason: "failed", retryable: false });
  }));

  it.live("starts, resumes and forks a conversation", () => Effect.gen(function* () {
    const flags = (fork?: boolean) => Effect.map(start(fork === undefined ? {} : { conversation: { nativeSessionId: "n-1", fork } }), ({ args }) => args.join(" "));
    expect(yield* flags()).not.toMatch(/--resume|--fork-session/);
    expect(yield* flags(false)).toContain("--resume=n-1");
    expect(yield* flags(false)).not.toContain("--fork-session");
    expect(yield* flags(true)).toMatch(/--resume=n-1.*--fork-session/);
  }));

  it.live("checks a model by its full name too, and its default when none is named", () => Effect.gen(function* () {
    const reasonFor = (model: string, reasoning: ReasoningLevel) => Effect.gen(function* () {
      const ended = yield* (yield* tryTurn(claudeProvider, standIn, "answers", { model, reasoning })).run();
      return ended._tag === "Failure" ? ended.failure.message : "answered";
    });
    expect(yield* reasonFor("claude-opus-9", "max")).toBe("answered");
    expect(yield* reasonFor("auto", "medium")).toBe("answered");
    expect(yield* reasonFor("auto", "max")).toMatch(/"sonnet" does not take the reasoning level "max". It takes: low, medium, high/);
    expect(yield* reasonFor("haiku", "low")).toMatch(/does not let its reasoning be set/);
  }));

  it.live("gets the settings folder, key and address the operator set, and nothing else that the worker has", () => Effect.gen(function* () {
    // The SDK runs in the worker, so what it adds must not come from there.
    vi.stubEnv("A_SECRET_OF_THE_WORKER", "secret");
    vi.stubEnv("ANTHROPIC_API_KEY", "of the worker");
    const setup = { homePath: "/srv/claude-b", apiKey: " user-key ", baseUrl: "https://gateway.example/v1" };
    const set = { CLAUDE_CONFIG_DIR: "/srv/claude-b", ANTHROPIC_API_KEY: "user-key", ANTHROPIC_BASE_URL: "https://gateway.example/v1" };
    expect((yield* start({ setup, env: { ANTHROPIC_API_KEY: "host" } })).env).toMatchObject(set);
    const { env } = yield* start({ env: { ANTHROPIC_API_KEY: "host", LANG: "C" } });
    const fromSystem = ["PWD", "OLDPWD", "SHLVL", "_", "__CF_USER_TEXT_ENCODING"];
    expect(Object.keys(env).filter((name) => !fromSystem.includes(name)).sort()).toEqual([
      "BUN_ENABLE_CRASH_REPORTING",
      "CLAUDE_AGENT_SDK_VERSION",
      "CLAUDE_CODE_ENTRYPOINT",
      "CLAUDE_CODE_SDK_READS_SESSION_STATE",
      "LANG",
      "PATH",
    ]);
  }));

  it("signs in with the operator's program and folder, and opens no page on the worker", () => {
    const { host } = turnRequest({ env: { ANTHROPIC_API_KEY: "host" } });
    const login = claudeProvider.signIn?.login?.({ binaryPath: "/opt/claude-2", homePath: "/srv/claude-b" }, host);
    expect(login).toMatchObject({ bin: "/opt/claude-2", args: ["auth", "login"], env: { CLAUDE_CONFIG_DIR: "/srv/claude-b", BROWSER: "echo" } });
    expect(login?.env).not.toHaveProperty("ANTHROPIC_API_KEY");
  });

  it.live("that dies half way fails the turn with what it had said, and why", () => Effect.gen(function* () {
    const trial = yield* tryTurn(claudeProvider, saying([init, writes("Half "), writes("an ans")], "echo 'out of memory' >&2", "exit 3"), "answers");
    expect(failureOf(yield* trial.run())).toMatchObject({
      reason: "crashed",
      retryable: true,
      exitCode: 3,
      said: "Half an ans",
      message: "out of memory",
      nativeSessionId: "claude-uuid-1",
    });
  }));

  it.live("that is no Claude Code at all fails the turn, and the list of models", () => Effect.gen(function* () {
    const trial = yield* tryTurn(claudeProvider, standIn, "answers", { setup: { binaryPath: "/usr/bin/false" } });
    expect(failureOf(yield* trial.run())).toMatchObject({ reason: "crashed", exitCode: 1 });
    expect(yield* Effect.flip(claudeProvider.models(trial.instance))).toMatchObject({ reason: "crashed", message: "Claude Code did not list its models" });
  }));

  it.effect("that never answers is not waited for when it is asked for its models", () => Effect.gen(function* () {
    const trial = yield* tryTurn(claudeProvider, standIn, "answers");
    rmSync(join(trial.setup.binaryPath ?? "", "..", "introduction"));
    const asking = yield* Effect.forkChild(Effect.flip(claudeProvider.models(trial.instance)));
    yield* Effect.promise(() => vi.waitFor(() => expect(trial.seen()).toContain("initialize"), { timeout: 10_000 }));
    yield* TestClock.adjust("20 seconds");
    expect(yield* Fiber.join(asking)).toMatchObject({ reason: "crashed", retryable: true });
    expect(trial.isRunning()).toBe(false);
  }));
});

describe("Claude Code's limits", { timeout: 30_000 }, () => {
  const asked = (usage?: object) => Effect.gen(function* () {
    const trial = yield* tryTurn(claudeProvider, claudeStandIn(RECORDINGS, MODELS, usage), "answers");
    return { trial, limits: yield* limitsOf(claudeProvider, trial) };
  });
  const answer = (rate_limits: SDKControlGetUsageResponse["rate_limits"], rate_limits_available = true): SDKControlGetUsageResponse => ({
    session: { total_cost_usd: 0, total_api_duration_ms: 0, total_duration_ms: 0, total_lines_added: 0, total_lines_removed: 0, model_usage: {} },
    subscription_type: "max",
    rate_limits_available,
    rate_limits,
    behaviors: null,
  });
  const RESTART = "2027-03-01T12:00:00.000Z";
  const used = (utilization: number | null) => ({ utilization, resets_at: RESTART });

  it.live("are read for all models together and for each that has its own, without a turn", () => Effect.gen(function* () {
    const { trial, limits } = yield* asked(
      answer({
        five_hour: { utilization: 0, resets_at: null },
        seven_day: used(61),
        seven_day_oauth_apps: used(1),
        seven_day_opus: used(2),
        seven_day_sonnet: used(3),
        model_scoped: [{ display_name: "Opus", ...used(80) }],
        extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, utilization: 4 },
      }),
    );
    const weekly = { name: "Weekly", periodMinutes: 10_080, resetsAt: RESTART };
    expect(limits).toEqual(
      Result.succeed([
        { name: "5 hours", periodMinutes: 300, remainingPct: 100 },
        { ...weekly, remainingPct: 39 },
        // The older name for the same limit says less.
        { ...weekly, models: { label: "Opus", words: ["Opus"] }, remainingPct: 20 },
        { ...weekly, models: { label: "Sonnet", words: ["Sonnet"] }, remainingPct: 97 },
      ]),
    );
    expect(trial.seen()).toContain('"request":{"subtype":"get_usage","skip_behaviors":true}');
    expect(trial.seen()).not.toContain('"type":"user"');
    expect(trial.starts()).toBe(1);
    expect(trial.isRunning()).toBe(false);
  }));

  it.live("are none for a sign-in that has none", () => Effect.gen(function* () {
    expect((yield* asked(answer(null, false))).limits).toEqual(Result.succeed([]));
  }));

  it.live("are read past what this version does not know", () => Effect.gen(function* () {
    const odd = { rate_limits_available: true, rate_limits: { five_hour: "soon", seven_day: { utilization: 10, resets_at: 7 }, model_scoped: [{ name: "Opus" }, 7], seven_day_opus: { utilization: "all" } } };
    expect((yield* asked(odd)).limits).toEqual(Result.succeed([{ name: "Weekly", periodMinutes: 10_080, remainingPct: 90 }]));
  }));

  it.live("are unknown, not absent, when it does not say", () => Effect.gen(function* () {
    const older = Result.getOrThrow(Result.flip((yield* asked()).limits));
    expect(older.message).toMatch(/^Claude Code did not say what is left of its limits: .*get_usage/);
    const silent = [answer(null), answer({ five_hour: null, seven_day: used(null) }), { rate_limits_available: "yes" }, { rate_limits: {} }];
    for (const { limits } of yield* Effect.forEach(silent, asked, { concurrency: "unbounded" })) expect(limits).toMatchObject({ failure: { message: "Claude Code did not say what is left of its limits" } });
  }));
});

/** What a turn's messages come to, one output each. */
const readAll = (...messages: ReadonlyArray<SDKMessage>): ReadonlyArray<TurnOutput> => messages.map(messageReader("turn_1"));
const readOne = (message: SDKMessage, conversation?: TurnRequest["conversation"]): TurnOutput => messageReader("turn_1", conversation)(message);
/** The thoughts and text a turn's events leave, as the transcript puts them together. */
const shown = (outputs: ReadonlyArray<TurnOutput>) => {
  const items = new Map<string, string>();
  for (const { itemId, itemType, detailText, appendDelta } of outputs.flatMap(({ events }) => events)) {
    if (itemType === "reasoning" || itemType === "message_delta") items.set(itemId, appendDelta ? `${items.get(itemId) ?? ""}${detailText}` : detailText);
  }
  return [...items.values()];
};

describe("Claude Code's messages", () => {
  it("are handed on piece by piece as they are written, and come to the same text", () => {
    const thought = [thinks("Look "), thinks("first."), assistant([thinking("Look first.")])];
    const said = [writes("Let me "), writes("look."), assistant([text("Let me look.")]), assistant([ls])];
    const outputs = readAll(...thought, ...said, thinks("Fine."), assistant([thinking("Fine.")]), writes("All "), writes("good."));
    const events = outputs.flatMap((output) => output.events).filter(({ itemType }) => itemType === "reasoning" || itemType === "message_delta");
    expect(events.map(({ detailText, appendDelta }) => `${appendDelta ? "+" : "="}${detailText}`)).toEqual([
      "+Look ",
      "+first.",
      "=Look first.",
      "=Let me ",
      "+look.",
      "=Let me look.",
      "+Fine.",
      "=Fine.",
      "=All ",
      "+good.",
    ]);
    expect(shown(outputs)).toEqual(["Look first.", "All good.", "Fine."]);
    expect(outputs.map(({ assistantDelta = "" }) => assistantDelta).join("")).toBe("Let me look.All good.");
  });

  it("start over when an answer that broke off is started again", () => {
    const again = piece({ type: "message_start", message: assistant([]).message });
    expect(shown(readAll(writes("Half an"), again, writes("A whole "), writes("answer")))).toEqual(["A whole answer"]);
  });

  it("of an agent that this one started show its tools, and are not the answer", () => {
    const outputs = readAll(writes("From below", "tool_0"), assistant([text("From below"), ls], {}, "tool_0"));
    expect(outputs.map(({ finalAssistantText, assistantDelta }) => finalAssistantText ?? assistantDelta)).toEqual([undefined, undefined]);
    expect(outputs.flatMap(({ events }) => events.map(({ itemId }) => itemId))).toEqual(["tool_1"]);
  });

  // Only the start of a call was read, so every command of a turn that was long over was shown as still running.
  it("say how each call ended and what came of it, also in an agent that this one started", () => {
    const below: Block = { type: "tool_use", id: "tool_3", name: "Read", input: { file_path: "/work/notes.md" } };
    const picture = { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } } as const;
    const outputs = readAll(
      assistant([ls, lookUp]),
      assistant([below], {}, "tool_0"),
      told("tool_2", "No such product", { is_error: true }),
      told("tool_1", [{ type: "text", text: "notes.md" }, picture]),
      told("tool_3", undefined, {}, "tool_0"),
      told("tool_of_another_turn", "Late"),
      { ...told("tool_1", ""), message: { role: "user", content: "Not about a call" } },
    );
    const ended = outputs.slice(2).flatMap(({ events }) => events);
    expect(ended).toMatchObject([
      { itemId: "tool_2", status: "failed", title: "mcp__factorify__look_up_price", detailText: "No such product" },
      { itemId: "tool_1", itemType: "command_execution", status: "completed", title: "ls -la", detailText: "notes.md\n[image]" },
      { itemId: "tool_3", status: "completed", title: "/work/notes.md", detailText: "" },
    ]);
  });

  it("tell thinking, tool calls, text and cached usage", () => {
    const out = readOne(assistant([thinking("Inspecting stage output first."), ls, text("Stage looks healthy.")], { cache_creation_input_tokens: 500, cache_read_input_tokens: 400 }));
    expect(out).toMatchObject({ nativeSessionId: "claude-uuid-1", finalAssistantText: "Stage looks healthy." });
    expect(out.events.map((e) => e.itemType)).toEqual(["reasoning", "command_execution", "message_delta", "token_usage"]);
    const input = { command: "ls -la", opts: { all: [true] } };
    expect(out.events[1]).toMatchObject({ title: "ls -la", detailText: "", payloadJson: JSON.stringify({ tool: "Bash", input, command: "ls -la" }) });
    expect(out.events[3]).toMatchObject({ usedTokens: 1020, cachedTokens: 400 });
  });

  it("do not judge a tool of a server's by its name", () => {
    const itemType = (name: string) => readOne(assistant([{ type: "tool_use", id: "t1", name, input: {} }])).events[0]?.itemType;
    expect(["mcp__factorify__write_note", "WebSearch"].map(itemType)).toEqual(["mcp_tool_call", "web_search"]);
  });

  // A failed turn is {"type":"result","is_error":true}; it was read as the assistant's answer, so
  // a usage-limit turn was never flagged as a rate limit.
  it("tell a usage limit from an answer", () => {
    const out = readOne(result({ is_error: true, result: "Claude AI usage limit reached|1766300000" }));
    expect(out).toMatchObject({ turnFailed: true, rateLimited: true });
    expect(out.errorMessage).toContain("usage limit");
    expect(out.finalAssistantText).toBeUndefined();
    expect(out.events.map(({ itemType, status }) => [itemType, status])).toEqual([["dynamic_tool_call", "failed"], ["token_usage", "completed"]]);
  });

  it("say why any other turn failed, and leave one that did not alone", () => {
    expect(readOne(brokeOff([]))).toMatchObject({ turnFailed: true, errorMessage: "Agent turn failed (error_max_turns)" });
    expect(readOne(brokeOff(["Too many", "turns"]))).toMatchObject({ turnFailed: true, errorMessage: "Too many\nturns" });
    const fine = readOne(result({ result: "Done." }));
    expect(fine.turnFailed).toBeUndefined();
    expect(fine.finalAssistantText).toBe("Done.");
  });

  it.live("fail a turn that had begun to answer", () => Effect.gen(function* () {
    const trial = yield* tryTurn(claudeProvider, saying([init, assistant([text("Half an ans")]), result({ is_error: true, result: SOMETHING_BROKE })]), "answers");
    const failure = failureOf(yield* trial.run());
    expect(failure).toMatchObject({ reason: "failed", said: "Half an ans" });
    expect(failure.message).toContain(SOMETHING_BROKE);
  }));

  it.live("say what a turn cost, whether it answered or not", () => Effect.gen(function* () {
    const trial = yield* tryTurn(claudeProvider, standIn, "answers");
    expect(yield* trial.run()).toMatchObject({ success: { costMillicents: 1230, nativeSessionId: "claude-uuid-1" } });
    expect(readOne(result({ is_error: true, result: "x", total_cost_usd: 0.000001 })).costMillicents).toBe(1);
  }));

  const tokens = (input: number, cacheRead: number, cacheWrite: number, output: number): TokensByKind => ({ input, cacheRead, cacheWrite, output });
  const modelUsage = ({ input, cacheRead, cacheWrite, output }: TokensByKind, costUSD: number): ModelUsage => ({
    inputTokens: input,
    cacheReadInputTokens: cacheRead,
    cacheCreationInputTokens: cacheWrite,
    outputTokens: output,
    costUSD,
    webSearchRequests: 0,
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
  });
  /** The end of a turn that used `own` itself, from a program whose count of the conversation stands at `total`. */
  const ending = (own: TokensByKind, total: TokensByKind, usd: number, more: Partial<SDKResultSuccess> = {}): SDKResultSuccess =>
    result({
      result: ANSWER,
      usage: { ...usage, input_tokens: own.input, cache_read_input_tokens: own.cacheRead, cache_creation_input_tokens: own.cacheWrite, output_tokens: own.output },
      total_cost_usd: usd,
      modelUsage: { "claude-sonnet-9": modelUsage(total, usd) },
      ...more,
    });
  const before = { costUsd: 0.02, tokens: tokens(2, 649, 3794, 4) };
  const own = tokens(3, 4442, 43, 5);
  const both = tokens(5, 5091, 3837, 9);

  // The program goes on counting from what a conversation had come to, so each turn that carried one on
  // was billed for all the turns before it as well.
  // @spec INV-DUR-070
  it.each([
    ["one that starts a conversation", ending(own, own, 0.05), undefined, { costMillicents: 5_000, tokens: own }],
    ["one that carries a conversation on", ending(own, both, 0.05), { nativeSessionId: "n-1", total: before }, { costMillicents: 3_000, tokens: own }],
    ["one that carries on a copy", ending(own, both, 0.05), { nativeSessionId: "n-1", fork: true, total: before }, { costMillicents: 3_000, tokens: own }],
    ["one whose program started agents of its own", ending(own, tokens(105, 5091, 3837, 109), 0.09), { nativeSessionId: "n-1", total: before }, { costMillicents: 7_000, tokens: tokens(103, 4442, 43, 105) }],
    ["one that was refused before it used anything", ending(tokens(0, 0, 0, 0), before.tokens, 0.02, { is_error: true }), { nativeSessionId: "n-1", total: before }, { costMillicents: 0 }],
    // Versions before 2.1.277, and any after a turn that was killed before it saved its count.
    ["one whose program counts from nothing each time", ending(own, own, 0.03), { nativeSessionId: "n-1", total: before }, { costMillicents: 3_000, tokens: own }],
    ["one whose program does not say what it counts", result({ result: ANSWER, total_cost_usd: 0.03 }), { nativeSessionId: "n-1" }, { costMillicents: 3_000 }],
  ])("cost only what they added to it: %s", (_, message, conversation, expected) => {
    expect(readOne(message, conversation)).toMatchObject(expected);
  });

  // @spec INV-DUR-070
  it.each([
    ["nobody kept what it had come to", ending(own, both, 0.05), { nativeSessionId: "n-1" }],
    ["the program went on from another count than the one that was kept", ending(own, tokens(5, 5091, 100, 9), 0.05), { nativeSessionId: "n-1", total: before }],
    ["its count is lower than the one that was kept", ending(own, both, 0.01), { nativeSessionId: "n-1", total: before }],
  ])("have no known cost, rather than that of the turns before them, when %s", (_, message, conversation) => {
    const { costMillicents, tokens: used, conversationTotal } = readOne(message, conversation);
    expect(costMillicents).toBeUndefined();
    // What the program counts for the turn itself is known all the same, and the next turn has a count to go by.
    expect(used).toEqual(own);
    expect(conversationTotal?.costUsd).toBe(message.total_cost_usd);
  });

  it("say what a conversation has come to over every model, and which model answers", () => {
    const small = modelUsage(tokens(1, 1, 1, 1), 0.01);
    const out = readOne(ending(own, both, 0.05, { total_cost_usd: 0.06, modelUsage: { "claude-sonnet-9": modelUsage(both, 0.05), "claude-haiku-9": small } }));
    expect(out).toMatchObject({ costMillicents: 6_000, conversationTotal: { costUsd: 0.06, tokens: tokens(6, 5092, 3838, 10) } });
    expect(readOne(init).model).toBe("claude-sonnet-9");
  });

  it.live("have no tokens when the program tells of none, rather than having used nothing", () => Effect.gen(function* () {
    const line = JSON.stringify({ type: "result", result: ANSWER, total_cost_usd: 0.03 });
    const trial = yield* tryTurn(claudeProvider, (_scene, dir) => fakeClaude(dir, ["cat > /dev/null", `echo '${line}'`]), "answers");
    expect(yield* trial.run()).toMatchObject({ success: { costMillicents: 3_000, tokens: undefined } });
  }));
});
