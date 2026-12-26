/**
 * Pacing: when the arms of a factory use different agents, the runs whose arm the control plane chooses go to
 * them so that the limits of each agent's subscription last until they start again, and little of them is left
 * over. It goes by what workers tell of these limits, and only when an operator has switched it on.
 */
import { type CurrentLimits, listCurrentLimits } from "@domains/agents";
import { agentsOf } from "@domains/factory-runs";
import { countsTowards, type ProviderLimit } from "@factorify/provider-core/model";
import { type ControlPlaneSqlite, parseJsonObject } from "@factorify/runtime";
import type { AgentChoice } from "@factorify/sdk/protocol";
import type { NamedAgent } from "@factorify/sdk/settings";
import { eq } from "drizzle-orm";
import type { Schema } from "effect";
import { whoAnswers } from "./arm-agents";
import type { ProviderPace } from "./pacing-schema";
import { banditArms } from "./schema";

const MINUTE_MS = 60_000;

/** A limit this near to lasting exactly as long as it should changes nothing. */
const ON_PACE = 0.1;

/** [provider_pacing] in config.toml, with what [[providers]] says of each provider. */
export interface PacingSettings {
  readonly enabled: boolean;
  /** An arm is left out, while another can be chosen, once this much or less is left of a limit of this provider that it uses up. */
  readonly reserveFloorOf: (providerId: string) => number;
  /** The most and the least that an arm's draw is multiplied by. */
  readonly maxBoostMultiplier: number;
  readonly minThrottleMultiplier: number;
}

/** What is left of the limits of one provider that are used up together. */
interface UsedLimits {
  readonly providerId: string;
  readonly limits: ReadonlyArray<ProviderLimit>;
}

/** By which settings, and when. */
interface Moment {
  readonly settings: PacingSettings;
  readonly nowMs: number;
}

/**
 * How much is left of a limit for each part of the time that is left until it starts again: 1 when it would last
 * exactly that long, used up evenly. The reserve is not there to be used, so it does not count, and 0 says that
 * nothing else is left.
 */
const paceOfLimit = (providerId: string, { remainingPct, periodMinutes, resetsAt = "" }: ProviderLimit, { settings, nowMs }: Moment): number => {
  const { maxBoostMultiplier, minThrottleMultiplier } = settings;
  const reserveFloorPct = settings.reserveFloorOf(providerId);
  if (remainingPct <= reserveFloorPct) return 0;
  const timeLeft = (Date.parse(resetsAt) - nowMs) / (periodMinutes * MINUTE_MS);
  // One that says no time has not been used yet.
  if (!(timeLeft > 0)) return 1;
  const pace = (remainingPct - reserveFloorPct) / (100 - reserveFloorPct) / Math.min(1, timeLeft);
  return Math.abs(pace - 1) <= ON_PACE ? 1 : Math.min(maxBoostMultiplier, Math.max(minThrottleMultiplier, pace));
};

/**
 * The same for limits that are used up together: the scarcest counts. Only the longest can say that there is
 * plenty, because the others start again soon whether they are used or not.
 */
const paceOfLimits = ({ providerId, limits }: UsedLimits, moment: Moment): number => {
  const longest = Math.max(...limits.map(({ periodMinutes }) => periodMinutes));
  return Math.min(
    ...limits.flatMap((limit) => {
      const pace = paceOfLimit(providerId, limit, moment);
      return pace < 1 || limit.periodMinutes === longest ? [pace] : [];
    }),
  );
};

/** The limits of a provider that are used up by an arm for which these answer. */
const usedBy = (choices: ReadonlyArray<AgentChoice>, { providerId, defaultModel, models, limits }: CurrentLimits): ReadonlyArray<ProviderLimit> => {
  const used = choices.filter(({ instanceId }) => instanceId === providerId).map(({ model }) => model ?? defaultModel ?? undefined);
  return limits.filter((limit) => used.some((model) => countsTowards(limit, model, models)));
};

/** What an arm's draw is multiplied by: 1 when nothing is known of the limits that it uses up, and 0 when it is to be left out. */
export const armMultiplier = (
  config: Schema.JsonObject,
  agents: ReadonlyArray<NamedAgent>,
  providers: ReadonlyArray<CurrentLimits>,
  moment: Moment,
): number => {
  const choices = whoAnswers(config, agents);
  const used = providers.map((provider) => ({ providerId: provider.providerId, limits: usedBy(choices, provider) })).filter(({ limits }) => limits.length > 0);
  return used.length > 0 ? Math.min(...used.map((limits) => paceOfLimits(limits, moment))) : 1;
};

/** What pacing does to an arm that uses up these limits. */
const effectOf = (used: UsedLimits, moment: Moment): Omit<ProviderPace, "models"> => {
  const pace = paceOfLimits(used, moment);
  if (pace > 0) return { effect: pace > 1 ? "more" : pace < 1 ? "less" : "usual" };
  const restarts = used.limits.filter((limit) => paceOfLimit(used.providerId, limit, moment) === 0).map(({ resetsAt }) => resetsAt ?? "");
  const until = restarts.includes("") ? undefined : restarts.sort().at(-1);
  return { effect: "left_out", ...(until === undefined ? {} : { until }) };
};

/**
 * What pacing does to a provider's arms, given who answers for the arms of each factory. It is told once when it is
 * the same for all of them. Where the arms of a factory all use up the same limits, pacing has nothing to choose.
 */
export const providerPaces = (provider: CurrentLimits, factories: ReadonlyArray<ReadonlyArray<ReadonlyArray<AgentChoice>>>, moment: Moment): ReadonlyArray<ProviderPace> => {
  const byModels = new Map(
    factories.flatMap((arms) => {
      const used = arms.map((choices) => usedBy(choices, provider));
      if (new Set(used.map((limits) => JSON.stringify(limits))).size < 2) return [];
      return used
        .filter((limits) => limits.length > 0)
        .map((limits) => [[...new Set(limits.flatMap(({ models }) => models?.label ?? []))].join(" and "), effectOf({ providerId: provider.providerId, limits }, moment)] as const);
    }),
  );
  const paces = [...byModels].map(([models, does]): ProviderPace => ({ models: models || null, ...does }));
  const [first, ...others] = paces;
  if (first && others.every(({ effect, until }) => effect === first.effect && until === first.until)) return [{ ...first, models: null }];
  return paces;
};

interface PacedArm {
  readonly id: string;
  readonly factory_id: string;
  readonly config_json: string;
}

/** Pacing as it is at one moment, for all runs that are started then. */
export interface Pacing {
  readonly isOn: boolean;
  /** What this arm's draw is multiplied by. */
  readonly multiplierOf: (arm: PacedArm) => number;
}

/** Make it once for each transaction, and not for each run: a batch may start a thousand. */
export const currentPacing = (db: ControlPlaneSqlite, settings: PacingSettings, nowMs = Date.now()): Pacing => {
  const providers = settings.enabled ? listCurrentLimits(db, nowMs) : [];
  const known = new Map<string, number>();
  return {
    isOn: settings.enabled,
    multiplierOf: ({ id, factory_id, config_json }) => {
      if (providers.length === 0) return 1;
      const multiplier = known.get(id) ?? armMultiplier(parseJsonObject(config_json), agentsOf(db, factory_id), providers, { settings, nowMs });
      known.set(id, multiplier);
      return multiplier;
    },
  };
};

/** What pacing does now, or would do if it were on, to the arms of each provider whose limits are known. */
export const currentPaces = (
  db: ControlPlaneSqlite,
  settings: PacingSettings,
  nowMs = Date.now(),
): ReadonlyArray<{ readonly providerId: string; readonly paces: ReadonlyArray<ProviderPace> }> => {
  const arms = db.select().from(banditArms).where(eq(banditArms.status, "active")).all();
  const factories = [...new Set(arms.map(({ factory_id }) => factory_id))].map((factoryId) => {
    const agents = agentsOf(db, factoryId);
    return arms.filter(({ factory_id }) => factory_id === factoryId).map(({ config_json }) => whoAnswers(parseJsonObject(config_json), agents));
  });
  return listCurrentLimits(db, nowMs).map((provider) => ({ providerId: provider.providerId, paces: providerPaces(provider, factories, { settings, nowMs }) }));
};
