export type MetricSourceKind =
  | "manual"
  | "export"
  | "webhook"
  | "api"
  | "website"
  | "connector";

export type MetricUnit = "count" | "ratio" | "percent" | "seconds" | "currency" | "score";

export interface RunMetricObservation {
  readonly id: string;
  readonly runId: string;
  readonly factoryId: string;
  readonly armId: string;
  readonly metricKey: string;
  readonly value: number;
  readonly unit: MetricUnit;
  readonly source: MetricSourceKind;
  readonly observedAt: string;
  readonly lagHours: number | null;
  readonly tagsJson: string;
}

export interface RewardTerm {
  readonly metricKey: string;
  readonly weight: number;
  readonly normalizeDivisor?: number; // e.g. 100 for percent -> [0, 1]
}

export const sliceMetricsByLagWindow = (
  observations: ReadonlyArray<RunMetricObservation>,
  minLagHours: number,
  maxLagHours: number,
): ReadonlyArray<RunMetricObservation> =>
  observations.filter(
    (o) => o.lagHours !== null && o.lagHours >= minLagHours && o.lagHours <= maxLagHours,
  );

export const latestMetricsByKey = (
  observations: ReadonlyArray<RunMetricObservation>,
): ReadonlyMap<string, RunMetricObservation> => {
  const byKey = new Map<string, RunMetricObservation>();
  for (const obs of observations) {
    const prev = byKey.get(obs.metricKey);
    if (!prev || obs.observedAt >= prev.observedAt) {
      byKey.set(obs.metricKey, obs);
    }
  }
  return byKey;
};

export const evaluateRewardFormula = (params: {
  readonly internalReward0to1: number;
  readonly internalWeight: number;
  readonly terms: ReadonlyArray<RewardTerm>;
  readonly observations: ReadonlyArray<RunMetricObservation>;
}): number => {
  const latest = latestMetricsByKey(params.observations);
  let weightedSum = params.internalReward0to1 * params.internalWeight;
  let totalWeight = params.internalWeight;

  for (const term of params.terms) {
    const obs = latest.get(term.metricKey);
    if (!obs) continue;
    const divisor = term.normalizeDivisor ?? (obs.unit === "percent" ? 100 : 1);
    const normalized = Math.max(0, Math.min(1, obs.value / divisor));
    weightedSum += normalized * term.weight;
    totalWeight += term.weight;
  }

  if (totalWeight <= 0) return 0;
  return Number(Math.max(0, Math.min(1, weightedSum / totalWeight)).toFixed(4));
};
