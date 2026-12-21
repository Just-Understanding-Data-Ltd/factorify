export interface RubricCriterion {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly evaluator: "deterministic" | "llm-judge" | "vision-judge" | "human-only";
  readonly scale: "binary" | "0-10" | "1-5";
  readonly weight: number;
  readonly hardBlocker?: boolean;
}

export interface CriterionScore {
  readonly criterionId: string;
  readonly rawScore: number; // binary: 0|1, 0-10: 0..10, 1-5: 1..5
  readonly passed: boolean;
  readonly evidence: string;
  readonly anchor?: string; // e.g. "15.5s" or "line:42"
}

export interface RubricEvaluationOutput {
  readonly overallScore0to100: number;
  readonly passed: boolean;
  readonly blockerIds: ReadonlyArray<string>;
  readonly normalizedByCriterion: Record<string, number>;
}

export const normalizeCriterionScore = (
  scale: RubricCriterion["scale"],
  raw: number,
): number => {
  if (scale === "binary") return raw >= 1 ? 100 : 0;
  if (scale === "1-5") return Math.max(0, Math.min(100, ((raw - 1) / 4) * 100));
  return Math.max(0, Math.min(100, raw * 10));
};

export const evaluateRubric = (
  criteria: ReadonlyArray<RubricCriterion>,
  scores: ReadonlyArray<CriterionScore>,
  passThreshold0to100: number,
): RubricEvaluationOutput => {
  const byId = new Map(scores.map((s) => [s.criterionId, s]));
  let weightSum = 0;
  let weightedTotal = 0;
  const blockerIds: Array<string> = [];
  const normalizedByCriterion: Record<string, number> = {};

  for (const c of criteria) {
    const entry = byId.get(c.id);
    if (!entry) {
      normalizedByCriterion[c.id] = 0;
      if (c.hardBlocker) blockerIds.push(c.id);
      weightSum += c.weight;
      continue;
    }
    const norm = normalizeCriterionScore(c.scale, entry.rawScore);
    normalizedByCriterion[c.id] = Math.round(norm * 10) / 10;
    weightSum += c.weight;
    weightedTotal += norm * c.weight;
    if (c.hardBlocker && !entry.passed) {
      blockerIds.push(c.id);
    }
  }

  const overallScore0to100 =
    weightSum > 0 ? Math.round((weightedTotal / weightSum) * 10) / 10 : 0;
  const passed =
    blockerIds.length === 0 && overallScore0to100 >= passThreshold0to100;

  return {
    overallScore0to100,
    passed,
    blockerIds,
    normalizedByCriterion,
  };
};

export interface AlignmentPair {
  readonly runId: string;
  readonly aiPass: boolean;
  readonly humanPass: boolean;
}

export interface JudgeAlignmentMetrics {
  readonly totalPairs: number;
  readonly agreementRate: number;
  readonly falsePositiveRate: number; // AI says pass, human says bad
  readonly falseNegativeRate: number; // AI says fail, human says good
  readonly cohensKappa: number;
}

export const computeJudgeAlignment = (
  pairs: ReadonlyArray<AlignmentPair>,
): JudgeAlignmentMetrics => {
  const n = pairs.length;
  if (n === 0) {
    return {
      totalPairs: 0,
      agreementRate: 0,
      falsePositiveRate: 0,
      falseNegativeRate: 0,
      cohensKappa: 0,
    };
  }
  let tp = 0;
  let tn = 0;
  let fp = 0;
  let fn = 0;
  for (const p of pairs) {
    if (p.aiPass && p.humanPass) tp++;
    else if (!p.aiPass && !p.humanPass) tn++;
    else if (p.aiPass && !p.humanPass) fp++;
    else fn++;
  }
  const po = (tp + tn) / n;
  const pAiYes = (tp + fp) / n;
  const pHumYes = (tp + fn) / n;
  const pAiNo = 1 - pAiYes;
  const pHumNo = 1 - pHumYes;
  const pe = pAiYes * pHumYes + pAiNo * pHumNo;
  const kappa = pe >= 1 ? 1 : (po - pe) / (1 - pe);

  return {
    totalPairs: n,
    agreementRate: Math.round(po * 1000) / 1000,
    falsePositiveRate: fp + tn > 0 ? Math.round((fp / (fp + tn)) * 1000) / 1000 : 0,
    falseNegativeRate: fn + tp > 0 ? Math.round((fn / (fn + tp)) * 1000) / 1000 : 0,
    cohensKappa: Math.round(kappa * 1000) / 1000,
  };
};
