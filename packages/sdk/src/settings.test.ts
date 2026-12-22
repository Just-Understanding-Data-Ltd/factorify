import { Result, type Schema } from "effect";
import { describe, expect, it } from "vitest";
import { Agent, choicesSetBy } from "./settings";

const agents = [Agent("writer", { model: "opus", reasoning: "high" }), Agent("critic", { instanceId: "codex-main" })];
const set = (arm: Schema.JsonObject, among: ReadonlyArray<Agent> = agents) => Result.merge(choicesSetBy(arm, among));

describe("what an arm sets", () => {
  it("lists the agents it changes, as they become", () => {
    expect(set({ tone: "dry", agents: { writer: { reasoning: "low" } } })).toEqual([{ agent: "writer", instanceId: "claude", model: "opus", reasoning: "low" }]);
    // An arm's own reasoning is for the agents that set none.
    expect(set({ reasoning: "low" })).toEqual([{ agent: "critic", instanceId: "codex-main", reasoning: "low" }]);
    expect(set({ tone: "dry", agents: { writer: { model: "opus" } } })).toEqual([]);
  });

  it("sets the one agent of a factory that names none", () => {
    expect(set({ provider: "pi", model: "small" }, [])).toEqual([{ instanceId: "pi", model: "small" }]);
    expect(set({ tone: "dry" }, [])).toEqual([]);
  });

  it("refuses an agent the factory does not declare, and settings it cannot read", () => {
    expect(set({ agents: { editor: {} } })).toBe('The arm sets "editor", which the factory does not declare. Its agents: writer, critic');
    expect(set({ agents: { editor: {} } }, [])).toMatch(/Its agents: none$/);
    expect(set({ agents: { writer: { reasoning: "highest" } } })).toMatch(/cannot be used/);
  });
});
