import { describe, expect, it } from "vitest";
import { thoughtEvent, usageEvents } from "./stream-line";

describe("thoughtEvent", () => {
  it("titles a whole thought with how it begins, and a piece of one with the same word for every agent", () => {
    const thought = `First\n  look. ${"x".repeat(100)}`;
    expect(thoughtEvent("t", thought, { done: true })).toMatchObject({
      itemId: "t",
      itemType: "reasoning",
      status: "completed",
      title: `First look. ${"x".repeat(66)}`,
      detailText: thought,
      appendDelta: false,
    });
    expect(thoughtEvent("t", "a piece", { append: true })).toMatchObject({ status: "inProgress", title: "Thinking", detailText: "a piece", appendDelta: true });
  });
});

describe("usageEvents", () => {
  it("tells only of counts that are known", () => {
    expect(usageEvents("turn", { usedTokens: 5, maxTokens: 10, cachedTokens: 0 })).toMatchObject([{ usedTokens: 5, maxTokens: 10 }]);
    expect(usageEvents("turn", { usedTokens: 5, cachedTokens: 0 })[0]).not.toHaveProperty("cachedTokens");
    for (const usage of [undefined, { usedTokens: 0 }, { usedTokens: Number.NaN }]) expect(usageEvents("turn", usage)).toEqual([]);
  });
});
