/** What GEPA decides by rule: which arms are worth improving, and which work shows what already goes well. */

/** What an arm achieved so far. What nobody has measured yet is given as the worst: 0, or Infinity for a cost. */
export interface ArmObjectives {
  readonly armId: string;
  readonly status: string;
  readonly trials: number;
  /** Mean reward; higher is better. */
  readonly quality0to1: number;
  /** How often the judge and a person agreed on its runs; higher is better. */
  readonly humanAgreement0to1: number;
  readonly costMillicentsPerPass: number;
  readonly avgWorkMs: number;
}

/** At least as good on every objective, and better on one. */
const dominates = (a: ArmObjectives, b: ArmObjectives): boolean =>
  a.quality0to1 >= b.quality0to1 &&
  a.humanAgreement0to1 >= b.humanAgreement0to1 &&
  a.costMillicentsPerPass <= b.costMillicentsPerPass &&
  a.avgWorkMs <= b.avgWorkMs &&
  (a.quality0to1 > b.quality0to1 ||
    a.humanAgreement0to1 > b.humanAgreement0to1 ||
    a.costMillicentsPerPass < b.costMillicentsPerPass ||
    a.avgWorkMs < b.avgWorkMs);

/** The active arms with results that no other one beats on everything, best quality first. */
export const computeParetoFrontier = (arms: ReadonlyArray<ArmObjectives>): ReadonlyArray<ArmObjectives> => {
  const eligible = arms.filter(({ status, trials }) => status === "active" && trials > 0);
  return eligible.filter((arm) => !eligible.some((other) => dominates(other, arm))).sort((a, b) => b.quality0to1 - a.quality0to1);
};

export interface GoldenRunCandidate {
  readonly score: number | null;
  /** The last thing a person said about it; null when nobody did. */
  readonly humanVerdict: string | null;
}

/**
 * Of runs that passed, the ones that show how it should be done: those a person called good first, then the
 * best scores from `minScore` up. One a person did not like is left out, whatever the judge said.
 */
export const harvestGoldenFewShots = <R extends GoldenRunCandidate>(passed: ReadonlyArray<R>, { minScore, max }: { readonly minScore: number; readonly max: number }): ReadonlyArray<R> => {
  const liked = ({ humanVerdict }: R) => Number(humanVerdict === "good");
  return passed
    .filter(({ score, humanVerdict }) => humanVerdict === "good" || (humanVerdict === null && score !== null && score >= minScore))
    .sort((a, b) => liked(b) - liked(a) || (b.score ?? 0) - (a.score ?? 0))
    .slice(0, max);
};
