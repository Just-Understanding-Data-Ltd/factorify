import { expect, it } from "vitest";
import { did, ran } from "../../testing/conversation";
import { contextUsage } from "./context-usage";

it("takes what the agent said last of how much of its context it uses", () => {
  const items = [did("token_usage", 1, 1, { used_tokens: 40_000, max_tokens: 100_000 }), ran("ls", 2, 3), did("token_usage", 4, 4, { used_tokens: 46_000 })];
  expect(contextUsage(items)).toEqual({ percent: 46, text: "46k of 100k tokens" });
});

it("takes no figure from where an old conversation was marked as shortened", () => {
  const items = [did("token_usage", 1, 1, { used_tokens: 92_000, max_tokens: 200_000 }), did("context_compaction", 2, 2, { used_tokens: 28_000, max_tokens: 100_000 })];
  expect(contextUsage(items)?.percent).toBe(46);
});

it("makes up no figure for an agent that says none", () => {
  expect(contextUsage([ran("ls", 2, 3)])).toBeNull();
});
