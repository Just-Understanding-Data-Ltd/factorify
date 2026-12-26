import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { countForAnswers } from "./fallback-arms";
import type { RunAnswer } from "./run-answers-schema";
import { openDurableWorkflowDb, seedRun } from "./testing";

const opus = { instanceId: "claude", model: "opus" };
const gemini = { instanceId: "agy", model: "gemini" };
const fast = { instanceId: "agy", model: "gemini-fast", reasoning: "low" } as const;
const stoodIn = (used: RunAnswer["used"], agent = "critic"): RunAnswer => ({ agent, requested: opus, used, fellBack: true, because: "provider_reserve_claude", questions: 1 });

/** A factory with these agents and an arm with these settings, and a run of it. */
const open = (agents: ReadonlyArray<object>, config: object) => {
  const { raw, db } = openDurableWorkflowDb();
  raw.prepare("INSERT INTO factories (id, agents_json) VALUES ('f1', ?)").run(JSON.stringify(agents));
  raw.prepare("INSERT INTO bandit_arms (id, factory_id, slug, config_json, updated_at) VALUES ('arm-1', 'f1', 'dry', ?, 'then')").run(JSON.stringify(config));
  seedRun(raw, { id: "r1" });
  raw.exec("UPDATE factory_runs SET arm_id = 'arm-1'");
  const Arms = Schema.Array(Schema.Struct({ slug: Schema.String, config_json: Schema.fromJsonString(Schema.JsonObject) }));
  const made = () => Schema.decodeUnknownSync(Arms)(raw.prepare("SELECT slug, config_json FROM bandit_arms WHERE id <> 'arm-1' ORDER BY slug").all());
  return { made, count: (...answers: ReadonlyArray<RunAnswer>) => countForAnswers(db, "r1", answers, "now") };
};

const MARKS = { role: "explore", createdBy: "fallback" };

describe("the arm of a fallback", () => {
  // @spec INV-WF-167
  it("sets the model that stood in for each agent that has it as a fallback, and keeps all else that the first arm sets", () => {
    const agents = [{ name: "writer" }, { name: "critic", ...opus, fallbacks: [gemini] }, { name: "viewer", ...gemini }];
    const { made, count } = open(agents, { role: "baseline", tone: "dry", provider: "claude", model: "sonnet", fallbacks: [fast], agents: { critic: { instructions: "Be strict." } } });
    count(stoodIn(gemini));
    count(stoodIn(gemini), stoodIn(fast, "writer"));
    const own = { tone: "dry", provider: "claude", model: "sonnet", fallbacks: [fast] };
    const critic = { ...gemini, instructions: "Be strict." };
    expect(made()).toEqual([
      { slug: "dry+agy/gemini", config_json: { ...own, ...MARKS, agents: { critic } } },
      { slug: "dry+agy/gemini+agy/gemini-fast:low", config_json: { ...own, ...MARKS, agents: { critic, writer: fast } } },
    ]);
  });

  // @spec INV-WF-167
  it("is one arm for the same models, in whatever order and for whichever agent they stood in", () => {
    const { made, count } = open([{ name: "writer" }], {});
    count(stoodIn(gemini), stoodIn(fast));
    count(stoodIn(fast, "writer"), stoodIn(gemini, "writer"), stoodIn(gemini));
    count();
    count(stoodIn(gemini), stoodIn(fast));
    expect(made()).toHaveLength(1);
  });

  // @spec INV-WF-167
  it("sets the model of the arm itself when the factory names no agents", () => {
    const { made, count } = open([], { tone: "dry", provider: "claude", model: "sonnet", fallbacks: [fast] });
    count(stoodIn(fast));
    expect(made()).toEqual([{ slug: "dry+agy/gemini-fast:low", config_json: { tone: "dry", provider: "agy", model: "gemini-fast", reasoning: "low", ...MARKS } }]);
  });
});
