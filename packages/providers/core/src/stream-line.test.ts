import { describe, expect, it } from "vitest";
import { callEvent, thoughtEvent, toldText, usageEvents } from "./stream-line";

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

describe("callEvent", () => {
  const call = { itemId: "c", itemType: "command_execution", title: "ls", tool: "Bash", input: { command: "ls" }, command: "ls" } as const;

  it("keeps what was asked apart from what came of it", () => {
    const asked = JSON.stringify({ tool: "Bash", input: { command: "ls" }, command: "ls" });
    expect(callEvent(call, "inProgress")).toEqual({ itemId: "c", itemType: "command_execution", status: "inProgress", title: "ls", detailText: "", payloadJson: asked });
    expect(callEvent(call, "completed", "notes.md")).toMatchObject({ status: "completed", detailText: "notes.md", payloadJson: asked });
    expect(callEvent({ itemId: "c", itemType: "command_execution", title: "ls" }, "completed", "notes.md")).not.toHaveProperty("payloadJson");
  });

  it("leaves out the middle of a very long output, as its end often says what went wrong", () => {
    const { detailText } = callEvent(call, "failed", `first${"x".repeat(50_000)}last`);
    expect(detailText.length).toBeLessThan(20_100);
    expect(detailText).toMatch(/^first/);
    expect(detailText).toMatch(/last$/);
    expect(detailText).toContain("(30009 characters left out)");
  });
});

describe("toldText", () => {
  it("reads text, names what is not text, and takes anything odd for nothing", () => {
    expect(toldText("plain")).toBe("plain");
    expect(toldText([{ type: "text", text: "one" }, { type: "image", data: "AAAA" }, { type: "text", text: "two" }])).toBe("one\n[image]\ntwo");
    for (const odd of [undefined, null, 7, {}, [7]]) expect(toldText(odd)).toBe("");
  });
});

describe("usageEvents", () => {
  it("tells only of counts that are known", () => {
    expect(usageEvents("turn", { usedTokens: 5, maxTokens: 10, cachedTokens: 0 })).toMatchObject([{ usedTokens: 5, maxTokens: 10 }]);
    expect(usageEvents("turn", { usedTokens: 5, cachedTokens: 0 })[0]).not.toHaveProperty("cachedTokens");
    for (const usage of [undefined, { usedTokens: 0 }, { usedTokens: Number.NaN }]) expect(usageEvents("turn", usage)).toEqual([]);
  });
});
