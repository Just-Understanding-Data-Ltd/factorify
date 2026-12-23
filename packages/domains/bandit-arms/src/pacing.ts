/**
 * Pacing: when the arms of a factory use different agents, the runs whose arm the control plane chooses go to
 * them so that the limits of each agent's subscription last until they start again, and little of them is left
 * over. It goes by what workers tell of these limits, and only when an operator has switched it on.
 */
import { type CurrentLimits, listCurrentLimits } from "@domains/agents";
import { countsTowards, type ProviderLimit } from "@factorify/provider-core/model";
import { type ControlPlaneSqlite, parseJsonObject } from "@factorify/runtime";
import type { NamedAgent } from "@factorify/sdk/settings";
import { eq } from "drizzle-orm";
import type { Schema } from "effect";
import { agentsOf, whoAnswers } from "./arm-agents";
import type { ProviderPace } from "./pacing-schema";
import { banditArms } from "./schema";

const MINUTE_MS = 60_000;

/** A limit this near to lasting exactly as long as it should changes nothing. */
const ON_PACE = 0.1;

/** [provider_pacing] in config.toml. */
export interface PacingSettings {
  readonly enabled: boolean;
  /** An arm is left out, while another can be chosen, once this much or less is left of a limit that it uses up. */
  readonly reserveFloorPct: number;
  /** The most and the least that an arm's draw is multiplied by. */
  readonly maxBoostMultiplier: number;
  readonly minThrottleMultiplier: number;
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
const paceOfLimit = ({ remainingPct, periodMinutes, resetsAt = "" }: ProviderLimit, { settings, nowMs }: Moment): number => {
  const { reserveFloorPct, maxBoostMultiplier, minThrottleMultiplier } = settings;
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
const paceOfLimits = (limits: ReadonlyArray<ProviderLimit>, moment: Moment): number => {
  const longest = Math.max(...limits.map(({ periodMinutes }) => periodMinutes));
  return Math.min(
    ...limits.flatMap((limit) => {
      const pace = paceOfLimit(limit, moment);
      return pace < 1 || limit.periodMinutes === longest ? [pace] : [];
    }),
  );
};

/** What an arm's draw is multiplied by: 1 when nothing is known of the limits that it uses up, and 0 when it is to be left out. */
export const armMultiplier = (
  config: Schema.JsonObject,
  agents: ReadonlyArray<NamedAgent>,
  providers: ReadonlyArray<CurrentLimits>,
  moment: Moment,
): number => {
  const paces = whoAnswers(config, agents).flatMap(({ instanceId, model }) => {
    const provider = providers.find(({ providerId }) => providerId === instanceId);
    const used = provider?.limits.filter((limit) => countsTowards(limit, model ?? provider.defaultModel ?? undefined, provider.models)) ?? [];
    return used.length > 0 ? [paceOfLimits(used, moment)] : [];
  });
  return paces.length > 0 ? Math.min(...paces) : 1;
};

/** What pacing does to the arms that use a provider's models: told once when it is the same for all of these. */
export const providerPaces = ({ limits }: CurrentLimits, moment: Moment): ReadonlyArray<ProviderPace> => {
  const kinds = new Set(limits.map(({ models }) => models?.label ?? null));
  const paces = [...kinds].map((models): ProviderPace => {
    const used = limits.filter((limit) => limit.models === undefined || limit.models.label === models);
    const pace = paceOfLimits(used, moment);
    if (pace > 0) return { models, effect: pace > 1 ? "more" : pace < 1 ? "less" : "usual" };
    const restarts = used.filter((limit) => paceOfLimit(limit, moment) === 0).map(({ resetsAt }) => resetsAt ?? "");
    const until = restarts.includes("") ? undefined : restarts.sort().at(-1);
    return { models, effect: "left_out", ...(until === undefined ? {} : { until }) };
  });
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

/** Whether some factory has active arms that use different agents or models: only between such arms can pacing choose. */
export const hasArmsToPace = (db: ControlPlaneSqlite): boolean => {
  const arms = db.select().from(banditArms).where(eq(banditArms.status, "active")).all();
  const factoryIds = new Set(arms.map(({ factory_id }) => factory_id));
  return [...factoryIds].some((factoryId) => {
    const agents = agentsOf(db, factoryId);
    const answerers = arms
      .filter(({ factory_id }) => factory_id === factoryId)
      .map(({ config_json }) => whoAnswers(parseJsonObject(config_json), agents).map(({ instanceId, model }) => JSON.stringify([instanceId, model])).join());
    return new Set(answerers).size > 1;
  });
};
