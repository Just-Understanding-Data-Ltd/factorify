import { type AgentProcess, type ReasoningLevel, readStreamLine } from "@tx-agent-kit/provider-core";
import { turnProcess } from "@tx-agent-kit/provider-core/node";
import { ANSWER, cliStandIn, describeProvider, failureOf, type RequestChanges, SOMETHING_BROKE, tryTurn, turnRequest } from "@tx-agent-kit/provider-testing";
import { describe, expect, it } from "vitest";
import { claudeAgent, claudeProvider } from "./index";

const init = { type: "system", subtype: "init", session_id: "claude-uuid-1", tools: ["Read"] };
const result = (fields: object) => ({ type: "result", session_id: "claude-uuid-1", ...fields });
const standIn = cliStandIn({
  answers: {
    lines: [
      init,
      {
        type: "assistant",
        session_id: "claude-uuid-1",
        message: { role: "assistant", content: [{ type: "text", text: ANSWER }], usage: { input_tokens: 100, output_tokens: 20 } },
      },
      result({ subtype: "success", is_error: false, result: ANSWER, total_cost_usd: 0.0123, usage: { input_tokens: 100, output_tokens: 20 } }),
    ],
  },
  "uses a tool": {
    lines: [
      init,
      { type: "assistant", message: { content: [{ type: "tool_use", id: "tool_1", name: "mcp__factorify__look_up_price", input: { sku: "A1" } }] } },
      { type: "assistant", message: { content: [{ type: "text", text: ANSWER }] } },
      result({ subtype: "success", is_error: false, result: ANSWER }),
    ],
  },
  fails: { lines: [init, result({ subtype: "error_during_execution", is_error: true, result: SOMETHING_BROKE })], exitCode: 1 },
  "is rate limited": { lines: [init, result({ subtype: "success", is_error: true, result: "Claude AI usage limit reached|1766300000" })] },
  "is signed out": { lines: [init, result({ subtype: "success", is_error: true, result: "Not logged in · Please run /login" })], exitCode: 1 },
}, {
  argument: "--input-format",
  lines: [
    { type: "system", subtype: "ui_invalidate" },
    {
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "models",
        response: {
          models: [
            { value: "sonnet", resolvedModel: "claude-sonnet-9", displayName: "Sonnet", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"] },
            { value: "opus", resolvedModel: "claude-opus-9", displayName: "Opus", supportsEffort: true, supportedEffortLevels: ["high", "xhigh", "max"] },
            { value: "haiku", displayName: "Haiku" },
          ],
        },
      },
    },
  ],
});

describeProvider(claudeProvider, standIn, (_id, value) => `"--effort","${String(value)}"`);

const readLine = (line: object, seq = 1) => readStreamLine(claudeAgent.readLine, JSON.stringify(line), "turn_1", seq);
const start = (changes?: RequestChanges): AgentProcess => turnProcess(claudeAgent, turnRequest({ prompt: "Go", ...changes }));

/** Where the turn's tools would be served. */
const server = { url: "http://127.0.0.1:4321/mcp", token: "the-token", names: ["look_up", "note"], within: (env: Readonly<Record<string, string>>) => env, wasAsked: () => true };

describe("Claude Code's command", { timeout: 30_000 }, () => {
  it("starts, resumes and forks a conversation, away from the user's settings", () => {
    expect(start()).toMatchObject({ bin: "claude", stdinText: "Go\n" });
    const flags = (fork?: boolean) => start(fork === undefined ? {} : { conversation: { nativeSessionId: "n-1", fork } }).args.join(" ");
    expect(flags()).toContain("--setting-sources");
    expect(flags()).not.toContain("--resume");
    expect(flags(false)).toMatch(/--resume n-1$/);
    expect(flags(true)).toMatch(/--resume n-1 --fork-session$/);
  });

  it("is as it always was for a turn without settings", () => {
    expect(start({ model: "claude-cli:auto", reasoning: undefined, options: {} }).args.join(" ")).toBe(
      '-p --output-format stream-json --verbose --setting-sources  --settings {"disableAllHooks":true} --permission-mode dontAsk ' +
        '--disable-slash-commands --strict-mcp-config --mcp-config {"mcpServers":{}} --model sonnet',
    );
  });

  it("is allowed the turn's tools and nothing more, and no argument holds their token", () => {
    const { args, env } = turnProcess(claudeAgent, turnRequest(), {}, server);
    const without = start().args;
    const config = {
      type: "http",
      url: "${FACTORIFY_TOOLS_URL}",
      headers: { Authorization: "Bearer ${FACTORIFY_TOOLS_TOKEN}" },
      timeout: 86_400_000,
      alwaysLoad: true,
    };
    const place = without.indexOf("--mcp-config") + 1;
    expect(args).toEqual([
      ...without.slice(0, place),
      JSON.stringify({ mcpServers: { factorify: config } }),
      "--allowedTools",
      "mcp__factorify__look_up,mcp__factorify__note",
      ...without.slice(place + 1),
    ]);
    // It would otherwise answer without a tool that takes over two minutes.
    expect(env["CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS"]).toBe("0");
  });

  it("checks a model by its full name too, and its default when none is named", async () => {
    const reasonFor = async (model: string, reasoning: ReasoningLevel) => {
      const ended = await (await tryTurn(claudeProvider, standIn, "answers", { model, reasoning })).run();
      return ended._tag === "Failure" ? ended.failure.message : "answered";
    };
    expect(await reasonFor("claude-opus-9", "max")).toBe("answered");
    expect(await reasonFor("auto", "medium")).toBe("answered");
    expect(await reasonFor("auto", "max")).toMatch(/"sonnet" does not take the reasoning level "max". It takes: low, medium, high/);
    expect(await reasonFor("haiku", "low")).toMatch(/does not let its reasoning be set/);
  });

  it("uses the program, settings folder, key and address the operator set, and no key of the host's", () => {
    const setup = { binaryPath: "/opt/claude-2", homePath: "/srv/claude-b", apiKey: " user-key ", baseUrl: "https://gateway.example/v1" };
    expect(start({ setup, env: { ANTHROPIC_API_KEY: "host" } })).toMatchObject({
      bin: "/opt/claude-2",
      env: { CLAUDE_CONFIG_DIR: "/srv/claude-b", ANTHROPIC_API_KEY: "user-key", ANTHROPIC_BASE_URL: "https://gateway.example/v1" },
    });
    expect(start({ env: { ANTHROPIC_API_KEY: "host", PATH: "/usr/bin" } }).env).toEqual({ PATH: "/usr/bin" });
  });

  it("signs in with the operator's program and folder, and opens no page on the worker", () => {
    const { host } = turnRequest({ env: { ANTHROPIC_API_KEY: "host" } });
    const login = claudeProvider.signIn?.login?.({ binaryPath: "/opt/claude-2", homePath: "/srv/claude-b" }, host);
    expect(login).toMatchObject({ bin: "/opt/claude-2", args: ["auth", "login"], env: { CLAUDE_CONFIG_DIR: "/srv/claude-b", BROWSER: "echo" } });
    expect(login?.env).not.toHaveProperty("ANTHROPIC_API_KEY");
  });
});

describe("Claude Code's output", () => {
  it("reads thinking, tool calls, text and cached usage", () => {
    const out = readLine({
      type: "assistant",
      session_id: "claude-uuid-123",
      message: {
        content: [
          { type: "thinking", thinking: "Inspecting stage output first." },
          { type: "tool_use", id: "tool_1", name: "Bash", input: { command: "ls -la" } },
          { type: "text", text: "Stage looks healthy." },
        ],
        usage: { input_tokens: 100, cache_creation_input_tokens: 500, cache_read_input_tokens: 400, output_tokens: 20 },
      },
    });
    expect(out.nativeSessionId).toBe("claude-uuid-123");
    expect(out.finalAssistantText).toBe("Stage looks healthy.");
    expect(out.events.map((e) => e.itemType)).toEqual(["reasoning", "command_execution", "message_delta", "token_usage"]);
    expect(out.events[3]?.usedTokens).toBe(1020);
    expect(out.events[3]?.cachedTokens).toBe(400);
  });

  it("keeps nested tool input values", () => {
    const input = { command: "ls", opts: { all: [true] } };
    const out = readLine({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input }] } });
    expect(out.events.map((ev) => ev.title)).toEqual(["ls"]);
    expect(out.events.map((ev) => ev.detailText)).toEqual([JSON.stringify(input, null, 2)]);
  });

  it("does not judge a tool of a server's by its name", () => {
    const itemType = (name: string) => readLine({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name, input: {} }] } }).events[0]?.itemType;
    expect(["mcp__factorify__write_note", "WebSearch"].map(itemType)).toEqual(["mcp_tool_call", "web_search"]);
  });

  // A failed turn is {"type":"result","is_error":true}; it was read as the assistant's answer, so
  // a usage-limit turn was never flagged as a rate limit.
  it("flags a usage-limit result as a rate-limited failed turn, not an answer", () => {
    const out = readLine(result({ subtype: "success", is_error: true, result: "Claude AI usage limit reached|1766300000" }));
    expect(out).toMatchObject({ turnFailed: true, rateLimited: true });
    expect(out.errorMessage).toContain("usage limit");
    expect(out.finalAssistantText).toBeUndefined();
    expect(out.events.find((e) => e.itemType === "message_delta")).toBeUndefined();
    expect(out.events.some((e) => e.status === "failed")).toBe(true);
  });

  it("flags any other error result as a failed turn, and leaves a normal one alone", () => {
    const failed = readLine(result({ subtype: "error_max_turns", is_error: true }));
    expect(failed).toMatchObject({ turnFailed: true });
    expect(failed.errorMessage).toContain("error_max_turns");
    expect(failed.rateLimited).toBeUndefined();
    const fine = readLine(result({ subtype: "success", is_error: false, result: "Done." }));
    expect(fine.turnFailed).toBeUndefined();
    expect(fine.finalAssistantText).toBe("Done.");
  });

  it("fails a turn that Claude Code says failed after it had begun to answer", async () => {
    const text = { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Half an ans" }] } };
    const broken = cliStandIn({ answers: { lines: [init, text, result({ is_error: true, result: SOMETHING_BROKE })] }, fails: { lines: [] }, "is rate limited": { lines: [] }, "is signed out": { lines: [] } });
    const trial = await tryTurn(claudeProvider, broken, "answers");
    const failure = failureOf(await trial.run());
    expect(failure).toMatchObject({ reason: "failed", said: "Half an ans" });
    expect(failure.message).toContain(SOMETHING_BROKE);
  });

  it("reports what a turn cost, whether it answered or not", async () => {
    const trial = await tryTurn(claudeProvider, standIn, "answers");
    expect(await trial.run()).toMatchObject({ success: { costMillicents: 1230, nativeSessionId: "claude-uuid-1" } });
    expect(readLine(result({ is_error: true, result: "x", total_cost_usd: 0.000001 })).costMillicents).toBe(1);
  });
});
