import type { AgentStreamItemRow } from "./types";

export interface ContextUsageSummary {
  readonly usedTokens: number;
  readonly maxTokens: number;
  readonly cachedTokens: number;
  readonly reasoningTokens: number;
  readonly pct: number;
  readonly toolUses: number;
  readonly streamingCount: number;
  readonly compactionCount: number;
}

const TOOL_ITEM_TYPES = new Set([
  "command_execution",
  "file_change",
  "mcp_tool_call",
  "dynamic_tool_call",
  "collab_agent_tool_call",
  "web_search",
  "image_view",
]);

export const isToolUse = ({ item_type }: AgentStreamItemRow): boolean => TOOL_ITEM_TYPES.has(item_type);

export const computeContextUsage = (
  items: ReadonlyArray<AgentStreamItemRow>,
  messageCount: number,
): ContextUsageSummary => {
  let usedTokens = 0;
  let maxTokens = 200_000;
  let cachedTokens = 0;
  let reasoningTokens = 0;
  let toolUses = 0;
  let streamingCount = 0;
  let compactionCount = 0;

  for (const it of items) {
    if (it.used_tokens !== null && it.used_tokens >= 0) usedTokens = it.used_tokens;
    if (it.max_tokens !== null && it.max_tokens > 0) maxTokens = it.max_tokens;
    if (it.cached_tokens !== null && it.cached_tokens > 0) cachedTokens = it.cached_tokens;
    if (it.reasoning_tokens !== null && it.reasoning_tokens > 0) reasoningTokens = it.reasoning_tokens;
    if (it.status === "inProgress") streamingCount += 1;
    if (it.item_type === "context_compaction") compactionCount += 1;
    if (isToolUse(it)) toolUses += 1;
  }
  if (usedTokens === 0 && messageCount > 0) {
    usedTokens = messageCount * 1400;
  }
  const pct = Math.min(100, Math.round((usedTokens / Math.max(1, maxTokens)) * 100));
  return { usedTokens, maxTokens, cachedTokens, reasoningTokens, pct, toolUses, streamingCount, compactionCount };
};
