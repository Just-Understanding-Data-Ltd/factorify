/** What a run that passed earns its arm, from 0 to 1: the pure rules. run-reward.ts applies them to the database. */
import type { RewardFormula, RewardTerm } from "@factorify/sdk/factory-settings";
import type { RunMetric } from "./run-metrics";

export type Measurement = Pick<RunMetric, "metric_key" | "value" | "unit" | "observed_at" | "lag_hours"> & {
  readonly id?: string;
};

/** What is known of a run. */
export interface KnownRewardInputs {
  /** Null when nothing scored it. */
  readonly score: number | null;
  /** In the order they were recorded. */
  readonly metrics: ReadonlyArray<Measurement>;
  /** When it passed. */
  readonly endedAt: string;
  /** When it last went back to do finished work again. Null when it never did. */
  readonly replacedAt: string | null;
}

const HOUR_MS = 3_600_000;

const share = (part: number): number => Math.min(1, Math.max(0, part));

const scoreOf = (raw: number | null): number | null =>
  raw === null || !Number.isFinite(raw) ? null : share(raw / 100);

/** A time as a number. One that cannot be read counts as before any other. */
const instant = (at: string): number => {
  const ms = Date.parse(at);
  return Number.isNaN(ms) ? -Infinity : ms;
};

export const hoursBetween = (from: string, to: string): number => (instant(to) - instant(from)) / HOUR_MS;

const isInWindow = ({ afterHours }: RewardTerm, { lag_hours, observed_at }: Measurement, endedAt: string): boolean => {
  if (!afterHours) return true;
  const hours = lag_hours ?? hoursBetween(endedAt, observed_at);
  return hours >= afterHours.from && hours <= afterHours.to;
};

/** Whether it was measured before the run's work was replaced. An unreadable time does not tell, so it counts. */
const isOutdated = ({ observed_at }: Measurement, replacedAt: string | null): boolean =>
  replacedAt !== null && Date.parse(observed_at) < Date.parse(replacedAt);

/** The measurement a term goes by: the latest, and of two at once the one recorded last. */
const latestFor = (term: RewardTerm, { metrics, endedAt, replacedAt }: KnownRewardInputs): Measurement | undefined =>
  metrics
    .filter(
      (each) => each.metric_key === term.metric && Number.isFinite(each.value) && !isOutdated(each, replacedAt) && isInWindow(term, each, endedAt),
    )
    .reduce<Measurement | undefined>((latest, each) => (latest && instant(latest.observed_at) > instant(each.observed_at) ? latest : each), undefined);

const metricShare = ({ hitAt, fullMarkAt }: RewardTerm, { value, unit }: Measurement): number =>
  hitAt === undefined ? share(value / (fullMarkAt ?? (unit === "percent" ? 100 : 1))) : value >= hitAt ? 1 : 0;

interface WeightedTerm {
  readonly weight: number;
  readonly earned: number;
}

const weightedMean = (counted: ReadonlyArray<WeightedTerm>): number | undefined => {
  const total = counted.reduce((sum, { weight }) => sum + weight, 0);
  return total > 0 ? share(counted.reduce((sum, { weight, earned }) => sum + earned * (weight / total), 0)) : undefined;
};

export interface MeasuredTerm {
  readonly term: RewardTerm;
  readonly measurement: Measurement;
}

export interface StrictReward {
  readonly reward: number;
  readonly metrics: ReadonlyArray<MeasuredTerm>;
}

/**
 * Evaluate a formula strictly: returns undefined unless every metric term has a valid measurement
 * (respecting afterHours, lagHours and replaced work) and a finite score exists when scoreWeight > 0.
 */
export const evaluateStrictReward = (formula: RewardFormula | undefined, known: KnownRewardInputs): StrictReward | undefined => {
  if (!formula) return undefined;
  const score = scoreOf(known.score);
  if (formula.scoreWeight > 0 && score === null) return undefined;
  const measured: Array<MeasuredTerm & { readonly earned: number }> = [];
  for (const term of formula.metrics) {
    const latest = latestFor(term, known);
    if (!latest) return undefined;
    measured.push({ term, measurement: latest, earned: metricShare(term, latest) });
  }
  const counted: Array<WeightedTerm> = [
    ...(score !== null && formula.scoreWeight > 0 ? [{ weight: formula.scoreWeight, earned: score }] : []),
    ...measured.map(({ term, earned }) => ({ weight: term.weight, earned })),
  ];
  const reward = weightedMean(counted);
  return reward === undefined ? undefined : { reward, metrics: measured.map(({ term, measurement }) => ({ term, measurement })) };
};

/** Strict reward in [0, 1], or undefined when any formula input is missing. */
export const strictRewardOf = (formula: RewardFormula | undefined, known: KnownRewardInputs): number | undefined =>
  evaluateStrictReward(formula, known)?.reward;

/**
 * Without a formula, the run's score, or everything when nothing scored it, since passing is all that is
 * known of it. With one, the weighted mean of what it counts and is known; when none of that is known yet,
 * the same as without one, so a run whose metrics come later is not taken for a bad one meanwhile.
 */
export const rewardOf = (formula: RewardFormula | undefined, known: KnownRewardInputs): number => {
  const score = scoreOf(known.score);
  if (!formula) return score ?? 1;
  const counted: Array<WeightedTerm> = [
    ...(score !== null && formula.scoreWeight > 0 ? [{ weight: formula.scoreWeight, earned: score }] : []),
    ...formula.metrics.flatMap((term) => {
      const latest = latestFor(term, known);
      return latest ? [{ weight: term.weight, earned: metricShare(term, latest) }] : [];
    }),
  ];
  return weightedMean(counted) ?? score ?? 1;
};
