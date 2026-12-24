import { round3 } from "@factorify/runtime";
import type { JudgeAlignment } from "./judge-alignment-schema";

interface AlignmentPair {
  readonly runId: string;
  readonly aiPass: boolean;
  readonly humanPass: boolean;
}

export const computeJudgeAlignment = (
  pairs: ReadonlyArray<AlignmentPair>,
): JudgeAlignment => {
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
  const count = (ai: boolean, human: boolean) => pairs.filter(({ aiPass, humanPass }) => aiPass === ai && humanPass === human).length;
  const [tp, tn, fp, fn] = [count(true, true), count(false, false), count(true, false), count(false, true)];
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
