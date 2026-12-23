/** What a run that passed earns its arm, from 0 to 1: the pure rules. run-reward.ts applies them to the database. */
import type { RewardFormula, RewardTerm } from "@factorify/sdk/factory-settings";
import type { RunMetric } from "./run-metrics";

export type Measurement = Pick<RunMetric, "id" | "metric_key" | "value" | "unit" | "observed_at" | "lag_hours">;

/** What is known of a run. */
export interface KnownOfRun {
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

const scoreOf = ({ score }: KnownOfRun): number | null => (score === null || !Number.isFinite(score) ? null : share(score / 100));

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
const latestFor = (term: RewardTerm, { metrics, endedAt, replacedAt }: KnownOfRun): Measurement | undefined =>
  metrics
    .filter(
      (each) => each.metric_key === term.metric && Number.isFinite(each.value) && !isOutdated(each, replacedAt) && isInWindow(term, each, endedAt),
    )
    .reduce<Measurement | undefined>((latest, each) => (latest && instant(latest.observed_at) > instant(each.observed_at) ? latest : each), undefined);

const metricShare = ({ hitAt, fullMarkAt }: RewardTerm, { value, unit }: Measurement): number =>
  hitAt === undefined ? share(value / (fullMarkAt ?? (unit === "percent" ? 100 : 1))) : value >= hitAt ? 1 : 0;

/** A metric that a formula counts, and the measurement it goes by. */
interface CountedMetric {
  readonly term: RewardTerm;
  readonly measurement: Measurement;
}

/** The metrics of a formula that are in, in its order. */
const countedMetrics = (formula: RewardFormula, known: KnownOfRun): ReadonlyArray<CountedMetric> =>
  formula.metrics.flatMap((term) => {
    const measurement = latestFor(term, known);
    return measurement ? [{ term, measurement }] : [];
  });

/** The weighted mean of a score and metrics, or undefined when none of them counts. */
const weigh = ({ scoreWeight }: RewardFormula, score: number | null, metrics: ReadonlyArray<CountedMetric>): number | undefined => {
  const counted = [
    ...(score === null ? [] : [{ weight: scoreWeight, earned: score }]),
    ...metrics.map(({ term, measurement }) => ({ weight: term.weight, earned: metricShare(term, measurement) })),
  ];
  const total = counted.reduce((sum, { weight }) => sum + weight, 0);
  return total > 0 ? share(counted.reduce((sum, { weight, earned }) => sum + earned * (weight / total), 0)) : undefined;
};

/**
 * Without a formula, the run's score, or everything when nothing scored it, since passing is all that is
 * known of it. With one, the weighted mean of what it counts and is known; when none of that is known yet,
 * the same as without one, so a run whose metrics come later is not taken for a bad one meanwhile.
 */
export const rewardOf = (formula: RewardFormula | undefined, known: KnownOfRun): number => {
  const score = scoreOf(known);
  return (formula && weigh(formula, score, countedMetrics(formula, known))) ?? score ?? 1;
};

export interface StrictReward {
  readonly reward: number;
  readonly metrics: ReadonlyArray<CountedMetric>;
}

/** What a run earned and what that goes by, once everything is known that the formula counts: until then runs cannot be compared by it. */
export const strictRewardOf = (formula: RewardFormula, known: KnownOfRun): StrictReward | undefined => {
  const score = scoreOf(known);
  const metrics = countedMetrics(formula, known);
  if (metrics.length < formula.metrics.length || (score === null && formula.scoreWeight > 0)) return undefined;
  const reward = weigh(formula, score, metrics);
  return reward === undefined ? undefined : { reward, metrics };
};
