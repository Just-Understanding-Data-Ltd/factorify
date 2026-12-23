import { expect, it } from "vitest";
import type { AgentStreamItemRow } from "../../lib/types";
import { computeContextUsage } from "./context-usage";

it("computes T3 context window usage, tool counts, and streaming state", () => {
  const command: AgentStreamItemRow = {
    id: "si_1",
    run_id: "run_1",
    session_id: "ses_1",
    stage_id: "generate",
    protocol: "claude-agent-rpc",
    turn_index: 1,
    item_type: "command_execution",
    status: "completed",
    title: "pnpm test",
    detail_text: "all green",
    payload_json: "{}",
    duration_ms: 1400,
    used_tokens: 92_000,
    max_tokens: 200_000,
    cached_tokens: 48_000,
    reasoning_tokens: 4_000,
    created_at: "2026-12-21T07:00:00Z",
    updated_at: "2026-12-21T07:00:02Z",
  };
  const usage = computeContextUsage(
    [
      command,
      { ...command, id: "si_2", item_type: "context_compaction", used_tokens: 28_000, cached_tokens: null, created_at: "2026-12-21T07:00:05Z" },
      { ...command, id: "si_3", item_type: "message_delta", status: "inProgress", used_tokens: null, max_tokens: null, cached_tokens: null, created_at: "2026-12-21T07:00:06Z" },
    ],
  );
  expect(usage.usedTokens).toBe(92_000);
  expect(usage.maxTokens).toBe(200_000);
  expect(usage.pct).toBe(46);
  expect(usage.cachedTokens).toBe(48_000);
  expect(usage.toolUses).toBe(1);
  expect(usage.streamingCount).toBe(1);
});
