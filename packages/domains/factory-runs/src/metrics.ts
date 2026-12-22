/** What a run that passed earns its arm, from 0 to 1: the pure rules. run-reward.ts applies them to the database. */
import type { RewardFormula, RewardTerm } from "@tx-agent-kit/sdk/factory-settings";
import type { RunMetric } from "./run-metrics";

export type Measurement = Pick<RunMetric, "metric_key" | "value" | "unit" | "observed_at" | "lag_hours">;

/** What is known of a run. */
interface Known {
  /** Null when nothing scored it. */
  readonly score: number | null;
  /** In the order they were recorded. */
  readonly metrics: ReadonlyArray<Measurement>;
  /** When it passed. */
  readonly endedAt: string;
}

const HOUR_MS = 3_600_000;

const share = (part: number): number => Math.min(1, Math.max(0, part));

/** A time as a number. One that cannot be read counts as before any other. */
const instant = (at: string): number => {
  const ms = Date.parse(at);
  return Number.isNaN(ms) ? -Infinity : ms;
};

const isInWindow = ({ afterHours }: RewardTerm, { lag_hours, observed_at }: Measurement, endedAt: string): boolean => {
  if (!afterHours) return true;
  const hours = lag_hours ?? (instant(observed_at) - instant(endedAt)) / HOUR_MS;
  return hours >= afterHours.from && hours <= afterHours.to;
};

/** The measurement a term goes by: the latest, and of two at once the one recorded last. */
const latestFor = (term: RewardTerm, { metrics, endedAt }: Known): Measurement | undefined =>
  metrics
    .filter((each) => each.metric_key === term.metric && Number.isFinite(each.value) && isInWindow(term, each, endedAt))
    .reduce<Measurement | undefined>((latest, each) => (latest && instant(latest.observed_at) > instant(each.observed_at) ? latest : each), undefined);

const metricShare = ({ hitAt, fullMarkAt }: RewardTerm, { value, unit }: Measurement): number =>
  hitAt === undefined ? share(value / (fullMarkAt ?? (unit === "percent" ? 100 : 1))) : value >= hitAt ? 1 : 0;

/**
 * Without a formula, the run's score, or everything when nothing scored it, since passing is all that is
 * known of it. With one, the weighted mean of what it counts and is known; when none of that is known yet,
 * the same as without one, so a run whose metrics come later is not taken for a bad one meanwhile.
 */
export const rewardOf = (formula: RewardFormula | undefined, known: Known): number => {
  const score = known.score === null || Number.isNaN(known.score) ? null : share(known.score / 100);
  const counted = [
    ...(formula && score !== null ? [{ weight: formula.scoreWeight, earned: score }] : []),
    ...(formula?.metrics ?? []).flatMap((term) => {
      const latest = latestFor(term, known);
      return latest ? [{ weight: term.weight, earned: metricShare(term, latest) }] : [];
    }),
  ];
  const total = counted.reduce((sum, { weight }) => sum + weight, 0);
  return total > 0 ? share(counted.reduce((sum, { weight, earned }) => sum + earned * (weight / total), 0)) : (score ?? 1);
};
