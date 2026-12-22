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

const round3 = (value: number): number => Math.round(value * 1000) / 1000;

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
    agreementRate: round3(po),
    falsePositiveRate: fp + tn > 0 ? round3(fp / (fp + tn)) : 0,
    falseNegativeRate: fn + tp > 0 ? round3(fn / (fn + tp)) : 0,
    cohensKappa: round3(kappa),
  };
};
