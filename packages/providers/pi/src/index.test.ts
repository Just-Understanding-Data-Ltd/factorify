import { readFileSync } from "node:fs";
import type { RpcSessionState } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "@effect/vitest";
import { turnProcess } from "@factorify/provider-core/node";
import { ANSWER, describeProvider, type RequestChanges, SOMETHING_BROKE, type Talk, talkingStandIn, tryTurn, turnRequest } from "@factorify/provider-testing";
import { Effect } from "effect";
import { piAgent, piProvider } from "./index";
import { type AssistantMessage, hear, type PiRecord } from "./rpc";

type Model = NonNullable<RpcSessionState["model"]>;
const SESSION = "pi-sess-77";
const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

const model = (id: string, provider: string, more: Partial<Model> = {}): Model => ({
  id,
  name: id,
  provider,
  api: "openai-completions",
  baseUrl: "http://127.0.0.1:9",
  reasoning: false,
  input: ["text"],
  cost: NO_COST,
  contextWindow: 1000,
  maxTokens: 100,
  ...more,
});
const thinker = model("deep", "one", { name: "Deep", reasoning: true, thinkingLevelMap: { off: null, minimal: null, max: "max" } });

const usage = (totalTokens: number, cost: number): AssistantMessage["usage"] => ({ ...NO_COST, input: 500, output: 18, totalTokens, cost: { ...NO_COST, total: cost } });
const message = (more: Partial<AssistantMessage>): AssistantMessage => ({
  role: "assistant",
  content: [],
  api: "openai-completions",
  provider: "one",
  model: "deep",
  usage: usage(0, 0),
  stopReason: "stop",
  timestamp: 1,
  ...more,
});
const ended = (more: Partial<AssistantMessage>): ReadonlyArray<PiRecord> => [
  { type: "message_end", message: message(more) },
  { type: "turn_end", message: message(more), toolResults: [] },
];
const said = (text: string, cost = 0) => ended({ content: [{ type: "text", text }], usage: usage(518, cost) });
const failed = (errorMessage: string, cost = 0) => ended({ stopReason: "error", errorMessage, usage: usage(0, cost) });
const delta = (type: "text_delta" | "thinking_delta", text: string): PiRecord => ({
  type: "message_update",
  usage: usage(0, 0),
  assistantMessageEvent: { type, contentIndex: 0, delta: text },
});
const settled: PiRecord = { type: "agent_settled", aborted: false };

/** pi, saying this once it has taken the prompt. */
const talk = (...records: ReadonlyArray<PiRecord>): Talk => {
  const answers = {
    get_state: [
      {
        type: "response",
        command: "get_state",
        success: true,
        data: {
          model: thinker,
          thinkingLevel: "medium",
          isStreaming: false,
          isCompacting: false,
          steeringMode: "all",
          followUpMode: "all",
          sessionId: SESSION,
          autoCompactionEnabled: true,
          messageCount: 0,
          pendingMessageCount: 0,
        },
      },
    ],
    get_available_models: [
      {
        type: "response",
        command: "get_available_models",
        success: true,
        data: { models: [thinker, model("plain", "one", { name: "Plain", reasoning: true }), model("shared", "one"), model("shared", "two", { reasoning: true })] },
      },
    ],
    prompt: [{ type: "response", command: "prompt", success: true, data: { disposition: "started" } }, { type: "agent_start" }, ...records],
  } satisfies Readonly<Record<string, ReadonlyArray<PiRecord>>>;
  return { answers };
};
const refused = (error: string): Talk => ({ answers: { ...talk().answers, prompt: [{ type: "response", command: "prompt", success: false, error } satisfies PiRecord] } });

const streamed = [delta("thinking_delta", "Keep it "), delta("thinking_delta", "brief."), delta("text_delta", "Hello "), delta("text_delta", "there")];
const answer = ended({
  content: [
    { type: "thinking", thinking: "Keep it brief." },
    { type: "text", text: ANSWER },
  ],
  usage: usage(518, 0.02),
});
const lookUp = { toolCallId: "call_1", toolName: "mcp__factorify__look_up_price" };
const talks = {
  answers: talk(...streamed, ...answer, settled),
  "uses a tool": talk(
    { type: "tool_execution_start", ...lookUp, args: { sku: "A1" } },
    { type: "tool_execution_end", ...lookUp, result: { content: [{ type: "text", text: ANSWER }], details: {} }, isError: false },
    ...said(ANSWER),
    settled,
  ),
  fails: talk(...failed(SOMETHING_BROKE), settled),
  "is rate limited": talk(...failed("429 rate_limit_error"), settled),
  "is signed out": refused("No API key found for anthropic. Use /login to sign in."),
  "says nothing": talk(settled),
  hangs: { ...talk(...streamed), stays: true },
};

describeProvider(piProvider, talkingStandIn(talks), (_id, value) => `"--thinking","${String(value)}"`);

/** A turn in which pi talks like this. */
const turnOf = (answers: Talk) => Effect.gen(function* () {
  const trial = yield* tryTurn(piProvider, talkingStandIn({ ...talks, answers }), "answers");
  return { trial, result: yield* trial.run() };
});
const resultOf = (...records: ReadonlyArray<PiRecord>) => Effect.map(turnOf(talk(...records, settled)), ({ result }) => result);

describe("Pi's models", { timeout: 30_000 }, () => {
  it.live("have the levels pi says, and a short name when it is only theirs", () => Effect.gen(function* () {
    const trial = yield* tryTurn(piProvider, talkingStandIn(talks), "answers");
    const models = yield* piProvider.models(trial.instance);
    const levels = models.map(({ options = [] }) => options.flatMap((option) => (option.type === "select" ? option.options.map(({ id }) => id) : [])).join(" "));
    expect(levels).toEqual(["low medium high max", "off minimal low medium high", "", "off minimal low medium high"]);
    expect(models.map(({ id, aliases, isDefault }) => ({ id, aliases, isDefault }))).toMatchObject([
      { id: "one/deep", aliases: ["deep"], isDefault: true },
      { id: "one/plain", aliases: ["plain"] },
      { id: "one/shared", aliases: undefined },
      { id: "two/shared", aliases: undefined },
    ]);
  }));
});

describe("Pi's command", () => {
  const turn = (changes?: RequestChanges) => turnProcess(piAgent, turnRequest({ prompt: "Go", ...changes }));
  const start = (changes?: RequestChanges) => turn(changes).args.join(" ");

  it("resumes and forks a conversation, with its sessions in the isolated home", () => {
    expect(start({ conversation: { nativeSessionId: "n-1" } })).toMatch(/--session n-1$/);
    expect(start({ conversation: { nativeSessionId: "n-1", fork: true } })).toMatch(/--fork n-1$/);
    expect(start()).toMatch(/--session-dir \S+\/isolated\/\.pi\/sessions$/);
  });

  // Without the last two, settings copied from the user could have pi trust the project's own, and install the
  // user's packages into the isolated home.
  it("leaves out everything of the user's and the project's, for a turn and for the list of models", () => {
    const bare = "--mode rpc --no-extensions --no-tools --no-skills --no-context-files --no-prompt-templates --no-approve --offline";
    expect(start().replace(/--session-dir \S+/, "--session-dir X")).toBe(`${bare} --session-dir X`);
    expect(piAgent.listModels?.start.args.join(" ")).toBe(bare.replace("rpc", "rpc --no-session"));
  });

  // @spec INV-WF-057
  it("is allowed the turn's tools and nothing more, and no argument or file holds their token", () => {
    const server = { url: "http://127.0.0.1:4321/mcp", token: "the-token", names: ["look_up", "note"], within: (env: Readonly<Record<string, string>>) => env, wasAsked: () => true };
    const { args } = turnProcess(piAgent, turnRequest(), {}, server);
    const extension = args.find((arg) => arg.endsWith(".js")) ?? "";
    expect(args.slice(0, -2).join(" ").replace(extension, "X")).toBe(
      "--mode rpc --no-extensions --extension builtin:mcp --extension X --tools mcp__factorify__look_up,mcp__factorify__note " +
        "--no-skills --no-context-files --no-prompt-templates --no-approve --offline",
    );
    expect(extension).toMatch(/\/isolated\/\.pi\/factorify-tools\.js$/);
    expect(readFileSync(extension, "utf8")).not.toMatch(/the-token|4321/);
  });

  it("takes a prompt that looks like a flag or a file, has lines, or is longer than an argument may be", () => {
    for (const prompt of ["--- A list", "@handle is my name", "--help", "One\nTwo\u2028Three"]) {
      expect(turn({ prompt }).args).not.toContain(prompt);
      const sent = turn({ prompt }).stdinText?.split("\n") ?? [];
      expect(sent).toEqual([JSON.stringify({ type: "get_state" }), JSON.stringify({ type: "prompt", message: prompt }), ""]);
    }
  });

  it("takes a key as an argument, and only one that is not blank", () => {
    expect(start({ setup: { apiKey: " user-key " } })).toContain("--api-key user-key");
    expect(start({ setup: { apiKey: "  " } })).not.toContain("--api-key");
  });

  it("does not take its key to an address other than its own", () => {
    expect(piProvider.missingSetup({ apiKey: "k", baseUrl: "https://gateway.test" })).toMatch(/remove the base URL/);
    expect(piProvider.missingSetup({ apiKey: "k" })).toBeUndefined();
    expect(piProvider.missingSetup({ baseUrl: "https://gateway.test" })).toBeUndefined();
  });
});

describe("Pi's turn", { timeout: 30_000 }, () => {
  it.live("hands on each piece of the answer and of the thinking as it comes, and the answer once", () => Effect.gen(function* () {
    const { trial, result } = yield* turnOf(talks.answers);
    expect(result).toMatchObject({ success: { text: ANSWER, nativeSessionId: SESSION, costMillicents: 2000, usage: { usedTokens: 518 } } });
    const events = trial.outputs.flatMap((output) => output.events).map(({ itemId, detailText, appendDelta }) => [itemId, detailText, appendDelta]);
    expect(events).toEqual([
      ["turn_1_think", "Keep it ", true],
      ["turn_1_think", "brief.", true],
      ["turn_1_msg", "Hello ", true],
      ["turn_1_msg", "there", true],
      ["turn_1_think", "Keep it brief.", false],
      ["turn_1_msg", ANSWER, false],
      ["turn_1_usage", "", undefined],
    ]);
  }));

  it.live("reads why a message failed, which nothing else says", () => Effect.gen(function* () {
    expect(yield* resultOf(...failed("429 Too many requests"))).toMatchObject({ failure: { reason: "rate_limited", retryable: true } });
    expect(yield* resultOf(...failed("401 Unauthorized"))).toMatchObject({ failure: { reason: "signed_out", retryable: false } });
  }));

  it.live("goes on while pi tries again, and adds up what each try cost", () => Effect.gen(function* () {
    const result = yield* resultOf(
      ...failed("429 Too many requests", 0.01),
      { type: "agent_end", messages: [], willRetry: true },
      { type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 1, errorMessage: "429 Too many requests" },
      ...said(ANSWER, 0.02),
      { type: "auto_retry_end", success: true, attempt: 1 },
      { type: "agent_end", messages: [], willRetry: false },
    );
    expect(result).toMatchObject({ success: { text: ANSWER, costMillicents: 3000 } });
  }));

  it.live("goes on while pi makes its conversation shorter, and counts what that cost", () => Effect.gen(function* () {
    const summed = { summary: "Short", firstKeptEntryId: "e1", tokensBefore: 900, usage: usage(40, 0.005) };
    const result = yield* resultOf(
      ...failed("prompt is too long", 0),
      { type: "agent_end", messages: [], willRetry: false },
      { type: "compaction_start", reason: "overflow" },
      { type: "compaction_end", reason: "overflow", result: summed, aborted: false, willRetry: true },
      ...said(ANSWER, 0.02),
    );
    expect(result).toMatchObject({ success: { text: ANSWER, costMillicents: 2500 } });
  }));

  it.live("does not take an answer that was cut off for a whole one", () => Effect.gen(function* () {
    const cut = yield* resultOf(...ended({ content: [{ type: "text", text: "Hello th" }], stopReason: "length", usage: usage(9, 0.02) }));
    expect(cut).toMatchObject({ failure: { reason: "failed", said: "Hello th", costMillicents: 2000 } });
  }));

  it.live("fails when pi dies half way, however it exits, with what was said, spent and known", () => Effect.gen(function* () {
    const half = talk(...failed("500 Try again", 0.01), delta("text_delta", "Hello th"));
    const died = (exitCode: number, stderr: string) => turnOf({ ...half, dies: { after: "prompt", exitCode, stderr } });
    const known = { said: "Hello th", nativeSessionId: SESSION, costMillicents: 1000 };
    expect((yield* died(1, "Out of memory")).result).toMatchObject({ failure: { ...known, reason: "crashed", exitCode: 1, message: "Out of memory" } });
    expect((yield* died(0, "")).result).toMatchObject({ failure: { ...known, reason: "failed" } });
    const silent = { ...talk(delta("text_delta", "Hello th")), dies: { after: "prompt", exitCode: 0, stderr: "" } };
    expect((yield* turnOf(silent)).result).toMatchObject({ failure: { reason: "failed", said: "Hello th" } });
  }));

  it.live("fails when pi stops before it listens, as it does for a conversation it does not have", () => Effect.gen(function* () {
    const { result } = yield* turnOf({ ...talk(), dies: { after: "start", exitCode: 1, stderr: "No session found matching 'n-1'" } });
    expect(result).toMatchObject({ failure: { reason: "crashed", exitCode: 1, message: "No session found matching 'n-1'" } });
  }));

  it.live("ends when no run starts: the prompt was refused, or something else dealt with it", () => Effect.gen(function* () {
    expect((yield* turnOf(refused("Cannot submit a prompt now"))).result).toMatchObject({ failure: { reason: "failed", message: "Cannot submit a prompt now", nativeSessionId: SESSION } });
    const handled: PiRecord = { type: "response", command: "prompt", success: true, data: { disposition: "handled" } };
    expect((yield* turnOf({ answers: { ...talk().answers, prompt: [handled] } })).result).toMatchObject({ failure: { reason: "failed" } });
  }));

  it.live("answers an extension that asks something with a cancel", () => Effect.gen(function* () {
    const asked: PiRecord = { type: "extension_ui_request", id: "ask-1", method: "confirm", title: "Go on?", message: "Really?" };
    const waiting = { answers: { ...talk(asked).answers, extension_ui_response: [...said(ANSWER), settled] } };
    const { trial, result } = yield* turnOf(waiting);
    expect(result).toMatchObject({ success: { text: ANSWER } });
    expect(trial.seen()).toContain(JSON.stringify({ type: "extension_ui_response", id: "ask-1", cancelled: true }));
  }));

  it.live("keeps the answer of a pi that does not leave when it is done, and stops it", () => Effect.gen(function* () {
    const { trial, result } = yield* turnOf({ ...talks.answers, stays: true });
    expect(result).toMatchObject({ success: { text: ANSWER } });
    yield* Effect.promise(() => vi.waitFor(() => expect(trial.isRunning()).toBe(false), { timeout: 500 }));
  }));

  it("reads a message in which some things are odd or new", () => {
    const content = [{ type: "text", text: 7 }, { type: "from tomorrow" }, { type: "text", text: ANSWER }];
    const odd = { type: "message_end", message: { role: "assistant", content, usage: { totalTokens: "many", cost: 3 }, stopReason: null, extra: {} } };
    expect(hear(JSON.stringify(odd), "turn_1", 1)).toMatchObject({ finalAssistantText: ANSWER });
  });
});
