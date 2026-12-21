import { describe, expect, it } from "vitest";
import { buildAgentSubprocessEnv, buildProtocolSpawnSpec, extractNativeSessionId } from "./oauth-adapters";
import { normalizeProtocolLine } from "./t3-stream-normalizer";

describe("normalizeProtocolLine across all 4 CLI harnesses", () => {
  it("normalizes Claude Code stream-json assistant + tool_use + thinking + result + cached usage", () => {
    const out1 = normalizeProtocolLine(
      "claude-agent-rpc",
      JSON.stringify({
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
      }),
      "turn_1",
      1,
    );
    expect(out1.nativeSessionId).toBe("claude-uuid-123");
    expect(out1.finalAssistantText).toBe("Stage looks healthy.");
    expect(out1.events.map((e) => e.itemType)).toEqual(["reasoning", "command_execution", "message_delta", "token_usage"]);
    expect(out1.events[3]?.usedTokens).toBe(1020);
    expect(out1.events[3]?.cachedTokens).toBe(400);
  });

  it("normalizes agy (acp) stream-json init, step_update, and result with usage", () => {
    const init = normalizeProtocolLine(
      "acp",
      JSON.stringify({ event: "init", conversation_id: "agy-conv-99" }),
      "turn_agy",
      1,
    );
    expect(init.nativeSessionId).toBe("agy-conv-99");

    const step = normalizeProtocolLine(
      "acp",
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "agy-conv-99",
          step_index: 1,
          state: "ACTIVE",
          step_type: "agent_response",
          text_delta: "SPIKE_OK",
        },
      }),
      "turn_agy",
      2,
    );
    expect(step.assistantDelta).toBe("SPIKE_OK");
    expect(step.events[0]?.itemType).toBe("message_delta");

    const res = normalizeProtocolLine(
      "acp",
      JSON.stringify({
        event: "result",
        result: {
          conversation_id: "agy-conv-99",
          status: "SUCCESS",
          response: "SPIKE_OK\n",
          usage: { input_tokens: 1200, output_tokens: 15, thinking_tokens: 30, total_tokens: 1245 },
        },
      }),
      "turn_agy",
      3,
    );
    expect(res.finalAssistantText).toBe("SPIKE_OK");
    expect(res.events.find((e) => e.itemType === "token_usage")?.usedTokens).toBe(1245);
    expect(res.events.find((e) => e.itemType === "token_usage")?.reasoningTokens).toBe(30);
  });

  it("normalizes pi (--mode json) session, message_update deltas, and message_end", () => {
    const sess = normalizeProtocolLine(
      "pi-rpc",
      JSON.stringify({ type: "session", version: 3, id: "pi-sess-77" }),
      "turn_pi",
      1,
    );
    expect(sess.nativeSessionId).toBe("pi-sess-77");

    const delta = normalizeProtocolLine(
      "pi-rpc",
      JSON.stringify({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: "SPIKE_OK" },
      }),
      "turn_pi",
      2,
    );
    expect(delta.assistantDelta).toBe("SPIKE_OK");

    const end = normalizeProtocolLine(
      "pi-rpc",
      JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "Keep it brief." },
            { type: "text", text: "SPIKE_OK" },
          ],
          usage: { input: 500, output: 18, totalTokens: 518 },
        },
      }),
      "turn_pi",
      3,
    );
    expect(end.finalAssistantText).toBe("SPIKE_OK");
    expect(end.events.map((e) => e.itemType)).toEqual(["reasoning", "message_delta", "token_usage"]);
    expect(end.events[2]?.usedTokens).toBe(518);
  });

  it("normalizes Codex exec --json thread.started, item.completed, and turn.failed quota errors", () => {
    const started = normalizeProtocolLine(
      "codex-app-server",
      JSON.stringify({ type: "thread.started", thread_id: "codex-th-1" }),
      "turn_cx",
      1,
    );
    expect(started.nativeSessionId).toBe("codex-th-1");

    const msg = normalizeProtocolLine(
      "codex-app-server",
      JSON.stringify({
        type: "item.completed",
        item: { id: "item_1", type: "agent_message", text: "Patched file." },
      }),
      "turn_cx",
      2,
    );
    expect(msg.finalAssistantText).toBe("Patched file.");

    const failed = normalizeProtocolLine(
      "codex-app-server",
      JSON.stringify({
        type: "turn.failed",
        error: { message: "You have hit your usage limit." },
      }),
      "turn_cx",
      3,
    );
    expect(failed.rateLimited).toBe(true);
    expect(failed.errorMessage).toContain("usage limit");
    expect(failed.events[0]?.status).toBe("failed");
  });

  it("builds OAuth-sanitized env by default and only injects explicit BYOK key when requested", () => {
    const oauthEnv = buildAgentSubprocessEnv(
      { protocol: "claude-agent-rpc" },
      { PATH: "/usr/bin", ANTHROPIC_API_KEY: "leaked-host-key", CLAUDECODE: "1" },
    );
    expect(oauthEnv.ANTHROPIC_API_KEY).toBeUndefined();
    expect(oauthEnv.CLAUDECODE).toBeUndefined();

    const byokEnv = buildAgentSubprocessEnv(
      { protocol: "claude-agent-rpc", byokApiKey: "sk-ant-user-byok" },
      { PATH: "/usr/bin", ANTHROPIC_API_KEY: "leaked-host-key" },
    );
    expect(byokEnv.ANTHROPIC_API_KEY).toBe("sk-ant-user-byok");

    const claudeSpec = buildProtocolSpawnSpec({
      sessionId: "s1",
      protocol: "claude-agent-rpc",
      providerId: "claude",
      model: "sonnet",
      prompt: "hi",
      workspacePath: "/tmp",
    });
    expect(claudeSpec.args).toContain("--setting-sources");
    expect(claudeSpec.stdinText).toBe("hi\n");

    const agySpec = buildProtocolSpawnSpec({
      sessionId: "s2",
      protocol: "acp",
      providerId: "agy",
      model: "auto",
      prompt: "hi",
      workspacePath: "/tmp",
    });
    expect(agySpec.bin).toBe("agy");
    expect(agySpec.args).toContain("--print=hi");

    expect(extractNativeSessionId("pi-rpc", "{\"type\":\"session\",\"id\":\"pi-1\"}\n", "fb")).toBe("pi-1");
  });

  // Codex numbers its items item_0, item_1, ... afresh in every run. Used as-is, the second
  // run's items hit the stream table's primary key (500, dropped by the worker) and a later
  // turn in the same run overwrote the earlier turn's items.
  it("scopes Codex item ids to the turn so they never collide across turns or runs", () => {
    const line = JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "Done." } });
    const itemIds = (turnId: string) =>
      normalizeProtocolLine("codex-app-server", line, turnId, 1).events.map((ev) => ev.itemId);
    expect(itemIds("turn_a")).toEqual(["turn_a_item_0"]);
    expect(itemIds("turn_b")).toEqual(["turn_b_item_0"]);
    for (const type of ["reasoning", "command_execution"] as const) {
      const events = normalizeProtocolLine(
        "codex-app-server",
        JSON.stringify({ type: "item.started", item: { id: "item_3", type, text: "x", command: "ls" } }),
        "turn_c",
        2,
      ).events;
      expect(events.map((ev) => ev.itemId)).toEqual(["turn_c_item_3"]);
    }
  });
});

describe("normalizeProtocolLine wire tolerance", () => {
  it("drops a field of an unexpected type instead of discarding the line", () => {
    const out = normalizeProtocolLine(
      "codex-app-server",
      JSON.stringify({
        type: "item.completed",
        item: { id: "item_1", type: "agent_message", text: "Hi", exit_code: "n/a" },
        usage: "unknown",
      }),
      "turn",
      1,
    );
    expect(out.finalAssistantText).toBe("Hi");
    expect(out.events.map((ev) => ev.itemType)).toEqual(["message_delta"]);
  });

  it("keeps nested tool input values", () => {
    const out = normalizeProtocolLine(
      "claude-agent-rpc",
      JSON.stringify({
        type: "assistant",
        message: {
          content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls", opts: { all: [true] } } }],
        },
      }),
      "turn",
      1,
    );
    expect(out.events.map((ev) => ev.title)).toEqual(["ls"]);
    expect(out.events.map((ev) => ev.detailText)).toEqual([
      JSON.stringify({ command: "ls", opts: { all: [true] } }, null, 2),
    ]);
  });

  it("returns no events for JSON that is not an object", () => {
    for (const line of ["null", "42", "[1,2]", "\"text\""]) {
      expect(normalizeProtocolLine("pi-rpc", line, "turn", 1)).toEqual({ events: [] });
    }
  });
});

// Claude reports a failed turn as {"type":"result","is_error":true}; it was read as the
// assistant's answer, so a usage-limit turn was never flagged as a rate limit.
describe("Claude error results", () => {
  it("flags a usage-limit result as a rate-limited failed turn, not an answer", () => {
    const out = normalizeProtocolLine(
      "claude-agent-rpc",
      JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "Claude AI usage limit reached|1766300000", session_id: "s1" }),
      "turn_e",
      9,
    );
    expect(out.turnFailed).toBe(true);
    expect(out.rateLimited).toBe(true);
    expect(out.errorMessage).toContain("usage limit");
    expect(out.finalAssistantText).toBeUndefined();
    expect(out.events.find((e) => e.itemType === "message_delta")).toBeUndefined();
    expect(out.events.some((e) => e.status === "failed")).toBe(true);
  });

  it("flags any other error result as a failed turn", () => {
    const out = normalizeProtocolLine(
      "claude-agent-rpc",
      JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: true, session_id: "s1" }),
      "turn_e",
      10,
    );
    expect(out.turnFailed).toBe(true);
    expect(out.rateLimited).toBeUndefined();
    expect(out.errorMessage).toContain("error_max_turns");
  });

  it("leaves a normal result alone", () => {
    const out = normalizeProtocolLine(
      "claude-agent-rpc",
      JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Done." }),
      "turn_e",
      11,
    );
    expect(out.turnFailed).toBeUndefined();
    expect(out.finalAssistantText).toBe("Done.");
  });
});

// Codex's input_tokens already include cached_input_tokens (OpenAI usage semantics), so
// adding them again doubled the context usage shown for every cached Codex turn.
describe("Codex token usage", () => {
  it("counts cached input once", () => {
    const out = normalizeProtocolLine(
      "codex-app-server",
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 24763, cached_input_tokens: 24448, output_tokens: 122 } }),
      "turn_u",
      1,
    );
    const usage = out.events.find((e) => e.itemType === "token_usage");
    expect(usage?.usedTokens).toBe(24763 + 122);
    expect(usage?.cachedTokens).toBe(24448);
  });
});
