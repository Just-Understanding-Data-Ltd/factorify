import { contextOf, type ContextUse } from "@wb/lib/conversations";
import type { AgentStreamItemRow } from "@wb/lib/types";

/** How much of its context an agent uses, by what it said last. Null when it never said. */
export const contextUsage = (items: ReadonlyArray<AgentStreamItemRow>): ContextUse | null => {
  // The figures of a compaction were estimates: no conversation was ever shortened.
  const told = items.filter(({ item_type }) => item_type !== "context_compaction");
  const used = told.flatMap(({ used_tokens }) => (used_tokens === null || used_tokens < 0 ? [] : [used_tokens])).at(-1) ?? null;
  const most = told.flatMap(({ max_tokens }) => (max_tokens === null || max_tokens <= 0 ? [] : [max_tokens])).at(-1) ?? null;
  return contextOf(used, most);
};
