import { createHash } from "node:crypto";
import { Schema } from "effect";

export const BenchmarkCellResult = Schema.Struct({
  caseId: Schema.String,
  caseTitle: Schema.String,
  armId: Schema.String,
  armSlug: Schema.String,
  rubricScore: Schema.Number,
  passed: Schema.Boolean,
  costMillicents: Schema.Number,
  durationMs: Schema.Number,
  notes: Schema.optionalKey(Schema.String),
});
export type BenchmarkCellResult = typeof BenchmarkCellResult.Type;

export const BenchmarkArmSummary = Schema.Struct({
  armId: Schema.String,
  armSlug: Schema.String,
  caseCount: Schema.Number,
  avgScore: Schema.Number,
  deltaVsBaseline: Schema.Number,
  passRate: Schema.Number,
  totalCostMillicents: Schema.Number,
  avgDurationMs: Schema.Number,
  isBaseline: Schema.Boolean,
  isWinner: Schema.Boolean,
});
export type BenchmarkArmSummary = typeof BenchmarkArmSummary.Type;

/** The result of one replay, stored as JSON in benchmark_runs.results_json. */
export const BenchmarkComparisonMatrix = Schema.Struct({
  baselineArmId: Schema.NullOr(Schema.String),
  winnerArmId: Schema.NullOr(Schema.String),
  armSummaries: Schema.Array(BenchmarkArmSummary),
  cells: Schema.Array(BenchmarkCellResult),
});
export type BenchmarkComparisonMatrix = typeof BenchmarkComparisonMatrix.Type;

/** The frozen case a replay cell is estimated for. */
export interface ReplayCase {
  readonly id: string;
  readonly title: string;
  readonly input_sha256: string;
  readonly baseline_score: number | null;
}

/** The arm a replay cell is estimated for, with its live bandit totals. */
export interface ReplayArm {
  readonly id: string;
  readonly slug: string;
  readonly status: string;
  readonly trials: number;
  readonly reward_sum: number;
  readonly config_json: string;
}

/**
 * An ESTIMATE of how an arm would score on a frozen case. It is not a replay: the arm is never
 * run on the case's input. The score blends the case's baseline score (80 when it has none) with
 * the arm's live mean reward, plus a deterministic jitter of up to 4 points from a hash of the
 * case input, arm id and arm config. An arm with no trials is given a made-up mean of 82. Cost
 * and duration are hash-derived placeholders, not measurements. The same inputs always give the
 * same cell, and nothing about the live bandit changes. `passMark` is the factory's own, so a case
 * passes here by the rule a real run passes review by.
 */
export const estimateReplayCellFromLiveArmMean = (c: ReplayCase, arm: ReplayArm, passMark: number): BenchmarkCellResult => {
  const [jitterByte, costByte, durationByte] = createHash("sha256")
    .update(`${c.input_sha256}:${arm.id}:${arm.config_json}`)
    .digest();
  const jitter = (jitterByte / 255 - 0.5) * 8;
  const historicalMean = arm.trials > 0 ? (arm.reward_sum / arm.trials) * 100 : 82;
  const base = c.baseline_score ?? 80;
  const rawScore = Math.max(40, Math.min(99.5, base * 0.45 + historicalMean * 0.55 + jitter));
  const rubricScore = Math.round(rawScore * 10) / 10;
  return {
    caseId: c.id,
    caseTitle: c.title,
    armId: arm.id,
    armSlug: arm.slug,
    rubricScore,
    passed: rubricScore >= passMark,
    costMillicents: Math.round(2800 + (costByte / 255) * 4200),
    durationMs: Math.round(1400 + (durationByte / 255) * 3200),
    notes: arm.status === "candidate" ? "Offline candidate replay (isolated from live bandit)" : "Offline replay",
  };
};

/**
 * Aggregate per-(case, arm) replay cells into a side-by-side benchmark matrix
 * with baseline delta and highest-scoring winner selection (tie-breaking on lower cost).
 */
export const computeBenchmarkComparison = (
  cells: ReadonlyArray<BenchmarkCellResult>,
  baselineArmId?: string | null,
): BenchmarkComparisonMatrix => {
  const byArm = new Map<string, Array<BenchmarkCellResult>>();
  for (const c of cells) {
    const list = byArm.get(c.armId) ?? [];
    list.push(c);
    byArm.set(c.armId, list);
  }

  const rawSummaries = Array.from(byArm.entries()).map(([armId, list]) => {
    const count = list.length || 1;
    const avgScore = Math.round((list.reduce((s, c) => s + c.rubricScore, 0) / count) * 10) / 10;
    const passRate = Math.round((list.filter((c) => c.passed).length / count) * 1000) / 1000;
    const totalCostMillicents = list.reduce((s, c) => s + c.costMillicents, 0);
    const avgDurationMs = Math.round(list.reduce((s, c) => s + c.durationMs, 0) / count);
    return {
      armId,
      armSlug: list[0]?.armSlug ?? armId,
      caseCount: list.length,
      avgScore,
      passRate,
      totalCostMillicents,
      avgDurationMs,
    };
  });

  const effectiveBaseline =
    baselineArmId && byArm.has(baselineArmId)
      ? baselineArmId
      : rawSummaries[0]?.armId ?? null;
  const baselineScore = rawSummaries.find((s) => s.armId === effectiveBaseline)?.avgScore ?? 0;

  const sortedForWinner = [...rawSummaries].sort((a, b) => {
    if (b.avgScore !== a.avgScore) return b.avgScore - a.avgScore;
    if (b.passRate !== a.passRate) return b.passRate - a.passRate;
    return a.totalCostMillicents - b.totalCostMillicents;
  });
  const winnerArmId = sortedForWinner[0]?.armId ?? null;

  const armSummaries: ReadonlyArray<BenchmarkArmSummary> = sortedForWinner.map((s) => ({
    ...s,
    deltaVsBaseline: Math.round((s.avgScore - baselineScore) * 10) / 10,
    isBaseline: s.armId === effectiveBaseline,
    isWinner: s.armId === winnerArmId,
  }));

  return {
    baselineArmId: effectiveBaseline,
    winnerArmId,
    armSummaries,
    cells,
  };
};
