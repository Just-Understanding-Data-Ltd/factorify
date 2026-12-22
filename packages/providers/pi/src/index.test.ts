import { readFileSync } from "node:fs";
import { readStreamLine } from "@tx-agent-kit/provider-core";
import { turnProcess } from "@tx-agent-kit/provider-core/node";
import { ANSWER, cliStandIn, describeProvider, type RequestChanges, SOMETHING_BROKE, tryTurn, turnRequest } from "@tx-agent-kit/provider-testing";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { piAgent, piProvider } from "./index";

const session = { type: "session", version: 3, id: "pi-sess-77" };
const end = {
  type: "message_end",
  message: {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "Keep it brief." },
      { type: "text", text: ANSWER },
    ],
    usage: { input: 500, output: 18, totalTokens: 518 },
  },
};

const thinker = { id: "deep", name: "Deep", provider: "one", reasoning: true, thinkingLevelMap: { off: null, minimal: null, max: "max" } };
const MODELS = {
  argument: "rpc",
  lines: [
    { id: "get_state", type: "response", command: "get_state", success: true, data: { model: thinker } },
    {
      id: "get_available_models",
      type: "response",
      command: "get_available_models",
      success: true,
      data: {
        models: [
          thinker,
          { id: "plain", name: "Plain", provider: "one", reasoning: true },
          { id: "shared", provider: "one", reasoning: false },
          { id: "shared", provider: "two", reasoning: true },
        ],
      },
    },
  ],
};

describeProvider(
  piProvider,
  cliStandIn({
    answers: { lines: [session, { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: ANSWER } }, end] },
    "uses a tool": {
      lines: [
        session,
        { type: "tool_execution_start", toolCallId: "call_1", toolName: "mcp__factorify__look_up_price", args: { sku: "A1" } },
        { type: "tool_execution_end", toolCallId: "call_1", toolName: "mcp__factorify__look_up_price", result: {}, isError: false },
        end,
      ],
    },
    fails: { lines: [session, { type: "error", error: { message: SOMETHING_BROKE } }] },
    "is rate limited": { lines: [session, { type: "error", error: { message: "429 rate_limit_error" } }] },
    "is signed out": { lines: [], stderr: "No API key found for anthropic. Use /login to sign in.\n", exitCode: 1 },
  }, MODELS),
  (_id, value) => `"--thinking","${String(value)}"`,
);

describe("Pi's models", { timeout: 30_000 }, () => {
  it("have the levels pi says, and a short name when it is only theirs", async () => {
    const trial = await tryTurn(piProvider, cliStandIn({ answers: { lines: [] }, fails: { lines: [] }, "is rate limited": { lines: [] }, "is signed out": { lines: [] } }, MODELS), "answers");
    const models = await Effect.runPromise(piProvider.models(trial.instance));
    const levels = models.map(({ options = [] }) => options.flatMap((option) => (option.type === "select" ? option.options.map(({ id }) => id) : [])).join(" "));
    expect(levels).toEqual(["low medium high max", "off minimal low medium high", "", "off minimal low medium high"]);
    expect(models.map(({ id, aliases, isDefault }) => ({ id, aliases, isDefault }))).toMatchObject([
      { id: "one/deep", aliases: ["deep"], isDefault: true },
      { id: "one/plain", aliases: ["plain"] },
      { id: "one/shared", aliases: undefined },
      { id: "two/shared", aliases: undefined },
    ]);
  });
});

/** Where the turn's tools would be served. */
const server = { url: "http://127.0.0.1:4321/mcp", token: "the-token", names: ["look_up", "note"], within: (env: Readonly<Record<string, string>>) => env, wasAsked: () => true };

describe("Pi's command", () => {
  const turn = (changes?: RequestChanges) => turnProcess(piAgent, turnRequest({ prompt: "Go", ...changes }));
  const start = (changes?: RequestChanges) => turn(changes).args.join(" ");

  it("resumes and forks a conversation, with its sessions in the isolated home", () => {
    expect(start({ conversation: { nativeSessionId: "n-1" } })).toMatch(/--session n-1$/);
    expect(start({ conversation: { nativeSessionId: "n-1", fork: true } })).toMatch(/--fork n-1$/);
    expect(start()).toMatch(/--session-dir \S+\/isolated\/\.pi\/sessions$/);
  });

  it("is as it always was for a turn without settings", () => {
    expect(start().replace(/--session-dir \S+/, "--session-dir X")).toBe(
      "--print --mode json --no-extensions --no-tools --no-skills --no-context-files --no-prompt-templates --session-dir X",
    );
  });

  it("is allowed the turn's tools and nothing more, and no argument or file holds their token", () => {
    const { args } = turnProcess(piAgent, turnRequest(), {}, server);
    const extension = args.find((arg) => arg.endsWith(".js")) ?? "";
    expect(args.slice(0, -2).join(" ").replace(extension, "X")).toBe(
      "--print --mode json --no-extensions --extension builtin:mcp --extension X --tools mcp__factorify__look_up,mcp__factorify__note " +
        "--no-approve --no-skills --no-context-files --no-prompt-templates",
    );
    expect(extension).toMatch(/\/isolated\/\.pi\/factorify-tools\.js$/);
    expect(readFileSync(extension, "utf8")).not.toMatch(/the-token|4321/);
  });

  it("takes a prompt that looks like a flag or a file, or is longer than an argument may be", () => {
    for (const prompt of ["--- A list", "@handle is my name", "--help"]) {
      expect(turn({ prompt }).stdinText).toBe(prompt);
      expect(turn({ prompt }).args).not.toContain(prompt);
    }
  });

  it("takes a key as an argument, and only one that is not blank", () => {
    expect(start({ setup: { apiKey: " user-key " } })).toContain("--api-key user-key");
    expect(start({ setup: { apiKey: "  " } })).not.toContain("--api-key");
  });
});

describe("Pi's output", () => {
  /** What becomes of a turn in which pi ends these messages. Pi exits 0 even when the last one failed. */
  const turnOf = async (...messages: ReadonlyArray<object>) => {
    const nothing = { lines: [] };
    const lines = messages.flatMap((message) => ["message_end", "turn_end"].map((type) => ({ type, message: { role: "assistant", content: [], ...message } })));
    const trial = await tryTurn(piProvider, cliStandIn({ answers: { lines }, fails: nothing, "is rate limited": nothing, "is signed out": nothing }), "answers");
    return trial.run();
  };
  const said = (text: string, cost: number) => ({ content: [{ type: "text", text }], stopReason: "stop", usage: { totalTokens: 9, cost: { total: cost } } });
  const failed = (errorMessage: string, cost = 0) => ({ stopReason: "error", errorMessage, usage: { cost: { total: cost } } });

  it("reads why a message failed, which nothing else says", async () => {
    expect(await turnOf(failed("429 Too many requests"))).toMatchObject({ failure: { reason: "rate_limited", retryable: true } });
    expect(await turnOf(failed("401 Unauthorized"))).toMatchObject({ failure: { reason: "signed_out", retryable: false } });
  });

  it("adds up what each message cost, those that failed before pi tried again too", async () => {
    expect(await turnOf(failed("429 Too many requests", 0.01), said(ANSWER, 0.02))).toMatchObject({ success: { text: ANSWER, costMillicents: 3000 } });
  });

  it("does not take an answer that was cut off for a whole one", async () => {
    const cut = await turnOf({ ...said("Hello th", 0.02), stopReason: "length" });
    expect(cut).toMatchObject({ failure: { reason: "failed", said: "Hello th", costMillicents: 2000 } });
  });

  it("reads the session, each delta and the message", () => {
    const readLine = (line: object) => readStreamLine(piAgent.readLine, JSON.stringify(line), "turn_1", 1);
    expect(readLine(session).nativeSessionId).toBe("pi-sess-77");
    const ended = readLine(end);
    expect(ended.finalAssistantText).toBe(ANSWER);
    expect(ended.events.map((e) => e.itemType)).toEqual(["reasoning", "message_delta", "token_usage"]);
    expect(ended.events[2]?.usedTokens).toBe(518);
  });
});
