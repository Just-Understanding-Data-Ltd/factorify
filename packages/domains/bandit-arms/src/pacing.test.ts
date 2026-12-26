import type { CurrentLimits } from "@domains/agents";
import type { ProviderLimit } from "@factorify/provider-core/model";
import type { AgentChoice } from "@factorify/sdk/protocol";
import type { NamedAgent } from "@factorify/sdk/settings";
import type { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { armMultiplier, providerPaces } from "./pacing";

const NOW = Date.parse("2026-06-03T12:00:00.000Z");
const HOUR_MS = 60 * 60_000;
const settings = { enabled: true, reserveFloorOf: () => 5, maxBoostMultiplier: 1.8, minThrottleMultiplier: 0.25 };
const moment = { settings, nowMs: NOW };

const inHours = (hours: number) => new Date(NOW + hours * HOUR_MS).toISOString();
/** What is left of a limit that starts again in this many hours. */
const weekly = (remainingPct: number, hours = 84, more: Partial<ProviderLimit> = {}): ProviderLimit => ({
  name: "Weekly",
  periodMinutes: 7 * 24 * 60,
  remainingPct,
  resetsAt: inHours(hours),
  ...more,
});
const short = (remainingPct: number, hours = 2.5): ProviderLimit => ({ ...weekly(remainingPct, hours), name: "5 hours", periodMinutes: 5 * 60 });
const opus = { label: "Opus", words: ["opus"] };

const provider = (providerId: string, limits: ReadonlyArray<ProviderLimit>, more: Partial<CurrentLimits> = {}): CurrentLimits => ({
  providerId,
  defaultModel: null,
  models: [],
  limits,
  ...more,
});

/** What an arm that uses Claude is multiplied by, with these limits left. */
const withClaude = (...limits: ReadonlyArray<ProviderLimit>) => armMultiplier({ provider: "claude" }, [], [provider("claude", limits)], moment);

describe("what an arm's draw is multiplied by", () => {
  it("is what is left of a limit, less the reserve, for each part of the time that is left until it starts again", () => {
    // Half of the week is still to come.
    expect(withClaude(weekly(76.25))).toBeCloseTo(1.5);
    expect(withClaude(weekly(28.75))).toBeCloseTo(0.5);
    // The same is plenty an hour before the end, and little at the start.
    expect(withClaude(weekly(28.75, 1))).toBe(1.8);
    expect(withClaude(weekly(28.75, 168))).toBeCloseTo(0.25);
  });

  it("is 1 when it would last about as long as it should, or when nothing has used it", () => {
    for (const remainingPct of [48.5, 52.5, 56]) expect(withClaude(weekly(remainingPct))).toBe(1);
    expect(withClaude(weekly(100, 168))).toBe(1);
    expect(withClaude({ name: "Weekly", periodMinutes: 7 * 24 * 60, remainingPct: 100 })).toBe(1);
    expect(withClaude(weekly(40, 84, { resetsAt: "soon" }))).toBe(1);
    // A clock that is behind the provider's.
    expect(withClaude(weekly(100, 200))).toBe(1);
  });

  it("stays between the least and the most, and is 0 once only the reserve is left", () => {
    expect(withClaude(weekly(100))).toBe(1.8);
    expect(withClaude(weekly(5.1))).toBe(0.25);
    expect(withClaude(weekly(5))).toBe(0);
    expect(withClaude(weekly(0, 1))).toBe(0);
    expect(withClaude({ name: "Weekly", periodMinutes: 7 * 24 * 60, remainingPct: 3 })).toBe(0);
  });

  it("goes by the scarcest limit, while only the longest says that there is plenty: a short one starts again soon", () => {
    expect(withClaude(weekly(100), short(28.75))).toBeCloseTo(0.5);
    expect(withClaude(weekly(28.75), short(100))).toBeCloseTo(0.5);
    expect(withClaude(weekly(100), short(4))).toBe(0);
    expect(withClaude(weekly(76.25), short(52.5))).toBeCloseTo(1.5);
    expect(withClaude(weekly(52.5), short(100))).toBe(1);
  });

  it("goes by the limits that the arm's model uses up", () => {
    const providers = [provider("claude", [weekly(76.25), weekly(3, 84, { models: opus })], { models: [{ id: "claude-opus-9", label: "Opus 9", aliases: ["best"] }] })];
    const multiplier = (config: Schema.JsonObject, among = providers) => armMultiplier(config, [], among, moment);
    expect(multiplier({ model: "claude-opus-9" })).toBe(0);
    expect(multiplier({ model: "best" })).toBe(0);
    expect(multiplier({ model: "sonnet" })).toBeCloseTo(1.5);
    expect(multiplier({})).toBeCloseTo(1.5);
    const [claude] = providers;
    expect(multiplier({}, claude ? [{ ...claude, defaultModel: "opus" }] : [])).toBe(0);
  });

  it("goes by whoever answers for the factory's agents under this arm: the scarcest of them", () => {
    const agents: ReadonlyArray<NamedAgent> = [{ name: "writer" }, { name: "critic", instanceId: "codex" }];
    const providers = [provider("claude", [weekly(28.75)]), provider("codex", [weekly(76.25)])];
    const multiplier = (config: Schema.JsonObject, among = agents) => armMultiplier(config, among, providers, moment);
    // An agent that names nobody is Claude's.
    expect(multiplier({})).toBeCloseTo(0.5);
    expect(multiplier({ agents: { writer: { instanceId: "codex" } } })).toBeCloseTo(1.5);
    // What the agent sets itself comes before what the arm sets for all.
    expect(multiplier({ provider: "codex" })).toBeCloseTo(1.5);
    expect(multiplier({ provider: "claude" }, [{ name: "critic", instanceId: "codex" }])).toBeCloseTo(1.5);
    // Of one whose limits nobody knows nothing can be said.
    expect(multiplier({ agents: { writer: { instanceId: "pi" } } })).toBeCloseTo(1.5);
    expect(multiplier({ provider: "pi" }, [])).toBe(1);
  });

  it("goes by the reserve of each provider", () => {
    const settings = { ...moment.settings, reserveFloorOf: (id: string) => (id === "claude" ? 20 : 5) };
    const left = (id: string) => armMultiplier({ provider: id }, [], [provider("claude", [weekly(15)]), provider("codex", [weekly(15)])], { ...moment, settings });
    expect(left("claude")).toBe(0);
    expect(left("codex")).toBeGreaterThan(0);
  });

  it("is 1 for an arm that only sounds like an agent, and for one whose settings cannot be read", () => {
    const providers = [provider("codex", [weekly(3)])];
    expect(armMultiplier({ title: "codex-gpt", role: "explore" }, [], providers, moment)).toBe(1);
    expect(armMultiplier({ provider: "codex", agents: "codex" }, [], providers, moment)).toBe(1);
  });
});

describe("what pacing does to a provider's arms", () => {
  const claude = (model?: string): ReadonlyArray<AgentChoice> => [{ instanceId: "claude", ...(model === undefined ? {} : { model }) }];
  const codex: ReadonlyArray<AgentChoice> = [{ instanceId: "codex" }];
  /** Where a factory can choose between an arm with Codex and one for each of these models of Claude. */
  const paces = (limits: ReadonlyArray<ProviderLimit>, ...models: ReadonlyArray<string>) => providerPaces(provider("claude", limits), [[codex, ...models.map(claude)]], moment);

  it("is told once when it is the same for all of its models", () => {
    expect(paces([weekly(100)], "sonnet")).toEqual([{ models: null, effect: "more" }]);
    expect(paces([weekly(52.5), short(52.5)], "sonnet", "haiku")).toEqual([{ models: null, effect: "usual" }]);
    expect(paces([weekly(20), weekly(20, 84, { models: opus })], "sonnet", "opus")).toEqual([{ models: null, effect: "less" }]);
  });

  it("is told for each kind of model where they differ, if an arm uses it", () => {
    const limits = [weekly(76.25), weekly(20, 84, { models: opus })];
    expect(paces(limits, "sonnet", "haiku", "opus")).toEqual([
      { models: null, effect: "more" },
      { models: "Opus", effect: "less" },
    ]);
    expect(paces(limits, "sonnet")).toEqual([{ models: null, effect: "more" }]);
    expect(paces(limits, "opus")).toEqual([{ models: null, effect: "less" }]);
  });

  it("leaves its arms out until the last of the limits that are down to the reserve starts again", () => {
    expect(paces([weekly(2, 60), short(1, 3)], "opus")).toEqual([{ models: null, effect: "left_out", until: inHours(60) }]);
    expect(paces([weekly(80), short(1, 3)], "opus")).toEqual([{ models: null, effect: "left_out", until: inHours(3) }]);
    expect(paces([{ name: "Weekly", periodMinutes: 7 * 24 * 60, remainingPct: 1 }], "opus")).toEqual([{ models: null, effect: "left_out" }]);
  });

  it("is nothing where all arms of a factory use up the same of its limits", () => {
    const told = (...factories: Parameters<typeof providerPaces>[1]) => providerPaces(provider("claude", [weekly(20), weekly(3, 84, { models: opus })]), factories, moment);
    expect(told([claude(), claude("sonnet")], [codex, codex], [])).toEqual([]);
    expect(told([claude("sonnet"), claude("opus")])).toEqual([
      { models: null, effect: "less" },
      { models: "Opus", effect: "left_out", until: inHours(84) },
    ]);
    expect(told([claude(), claude()], [claude(), codex])).toEqual([{ models: null, effect: "less" }]);
  });
});
