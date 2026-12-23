import { Result, type Schema } from "effect";
import { describe, expect, expectTypeOf, it } from "vitest";
import type { ArmConfig } from "./factory";
import { Agent } from "./agent";
import { type AgentSettings, choicesSetBy, choose, type Whom, type WrittenSettings } from "./settings";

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

describe("an agent that T3 Code runs", () => {
  const inT3 = { type: "t3", instanceId: "codex", model: "gpt-5.5" } as const;
  const chosen = (whom: Whom, arm: Schema.JsonObject = {}) => Result.merge(Result.map(choose(arm, whom), ({ choice }) => choice));

  it("is one of the instance t3, whose model says which of T3's own instances has it", () => {
    const writer = Agent("writer", { ...inT3, reasoning: "low", options: { fastMode: true }, instructions: "Write plainly." });
    expect(writer).toEqual({ name: "writer", instanceId: "t3", model: "codex/gpt-5.5", reasoning: "low", options: { fastMode: true }, instructions: "Write plainly." });
    expect(chosen({ agent: writer })).toEqual({ agent: "writer", instanceId: "t3", model: "codex/gpt-5.5", reasoning: "low", options: { fastMode: true } });
    // A model may have a slash of its own.
    expect(Agent("writer", { ...inT3, instanceId: "opencode", model: "vendor/large" }).model).toBe("opencode/vendor/large");
  });

  it("can be named by a step and by an arm", () => {
    expect(chosen({ ...inT3, reasoning: "high" })).toEqual({ instanceId: "t3", model: "codex/gpt-5.5", reasoning: "high" });
    expect(chosen({ agent: agents[0], ...inT3 })).toEqual({ agent: "writer", instanceId: "t3", model: "codex/gpt-5.5", reasoning: "high" });
    expect(set({ agents: { critic: { ...inT3, reasoning: "low" } } })).toEqual([{ agent: "critic", instanceId: "t3", model: "codex/gpt-5.5", reasoning: "low" }]);
  });

  it("needs both names, and says so to an arm that lacks one", () => {
    for (const settings of [{ type: "t3" }, { type: "t3", model: "gpt-5.5" }, { type: "t3", instanceId: "codex" }]) {
      expect(set({ agents: { writer: settings } })).toMatch(/cannot be used: .*type "t3" needs an instanceId.* and a model/);
    }
    expect(set({ agents: { writer: { ...inT3, model: "" } } })).toMatch(/cannot be used/);
    expect(set({ agents: { writer: { type: "t4", instanceId: "codex", model: "m" } } })).toMatch(/cannot be used/);
  });

  it("has types that ask for both", () => {
    type Arm = ArmConfig<"writer">;
    expectTypeOf(inT3).toExtend<WrittenSettings>();
    expectTypeOf(inT3).toExtend<Whom>();
    expectTypeOf<{ agents: { writer: typeof inT3 } }>().toExtend<Arm>();
    expectTypeOf<{ type: "t3"; instanceId: string }>().not.toExtend<WrittenSettings>();
    expectTypeOf<{ type: "t3"; model: string }>().not.toExtend<WrittenSettings>();
    expectTypeOf<{ type: "t3"; instanceId: string }>().not.toExtend<Whom>();
    expectTypeOf<{ type: "t4"; instanceId: string; model: string }>().not.toExtend<WrittenSettings>();
    expectTypeOf<{ agents: { writer: { type: "t3"; model: string } } }>().not.toExtend<Arm>();
    expectTypeOf<AgentSettings>().not.toHaveProperty("type");
  });
});
