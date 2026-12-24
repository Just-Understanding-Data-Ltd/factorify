import { round3 } from "@factorify/runtime";
import type { BenchmarkArmSummary, BenchmarkCellResult, BenchmarkComparisonMatrix } from "./benchmark-schema";

/** The frozen case an arm's score is estimated for. */
export interface EstimatedCase {
  readonly id: string;
  readonly title: string;
  readonly baseline_score: number | null;
}

/** The arm whose score is estimated, with its live bandit totals. It must have been tried. */
export interface EstimatedArm {
  readonly id: string;
  readonly slug: string;
  readonly trials: number;
  readonly reward_sum: number;
}

/**
 * How well an arm would do on a frozen case, going by past results only: the arm is never run on the
 * case's input. The score weighs what the case's own run scored against the arm's mean live reward, or is
 * that mean when the run was never scored. `passMark` is the factory's own as it stands, so a case
 * passes here by the rule a new run passes review by.
 */
export const estimateCell = (c: EstimatedCase, arm: EstimatedArm, passMark: number): BenchmarkCellResult => {
  const mean = (arm.reward_sum / arm.trials) * 100;
  const score = c.baseline_score === null ? mean : c.baseline_score * 0.45 + mean * 0.55;
  const rubricScore = Math.round(score * 10) / 10;
  return {
    caseId: c.id,
    caseTitle: c.title,
    armId: arm.id,
    armSlug: arm.slug,
    rubricScore,
    passed: rubricScore >= passMark,
    notes: "Estimate from past results, no arm was run",
  };
};

/**
 * The estimates put side by side: each arm's mean score, how far it is from the baseline, and the best arm.
 * Where the baseline is not among them, the first arm takes its place, and the answer says so.
 * Arms that do equally well keep the order they are given in. `untriedArms` have no results to estimate from.
 */
export const computeBenchmarkComparison = (
  cells: ReadonlyArray<BenchmarkCellResult>,
  baselineArmId: string | null,
  untriedArms: ReadonlyArray<string>,
): BenchmarkComparisonMatrix => {
  const rawSummaries = [...new Map(cells.map(({ armId, armSlug }) => [armId, armSlug]))].map(([armId, armSlug]) => {
    const own = cells.filter((cell) => cell.armId === armId);
    return {
      armId,
      armSlug,
      caseCount: own.length,
      avgScore: Math.round((own.reduce((total, { rubricScore }) => total + rubricScore, 0) / own.length) * 10) / 10,
      passRate: round3(own.filter(({ passed }) => passed).length / own.length),
    };
  });

  const baseline = rawSummaries.find(({ armId }) => armId === baselineArmId) ?? rawSummaries[0];

  const sortedForWinner = [...rawSummaries].sort((a, b) => {
    if (b.avgScore !== a.avgScore) return b.avgScore - a.avgScore;
    return b.passRate - a.passRate;
  });
  const winnerArmId = sortedForWinner[0]?.armId ?? null;

  const armSummaries: ReadonlyArray<BenchmarkArmSummary> = sortedForWinner.map((s) => ({
    ...s,
    deltaVsBaseline: Math.round((s.avgScore - (baseline?.avgScore ?? 0)) * 10) / 10,
    isBaseline: s.armId === baseline?.armId,
    isWinner: s.armId === winnerArmId,
  }));

  const isMissing = baselineArmId !== null && baseline !== undefined && baseline.armId !== baselineArmId;

  return {
    baselineArmId: baseline?.armId ?? null,
    ...(isMissing ? { missingBaselineArmId: baselineArmId } : {}),
    winnerArmId,
    armSummaries,
    untriedArms,
    cells,
  };
};
