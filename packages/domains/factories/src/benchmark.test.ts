import { describe, expect, it } from "vitest";
import { computeBenchmarkComparison, estimateCell, type EstimatedArm, type EstimatedCase } from "./benchmark";

const quadratics: EstimatedCase = { id: "case-1", title: "Quadratics", baseline_score: null };
const arm: EstimatedArm = { id: "arm-base", slug: "baseline", trials: 10, reward_sum: 7.5 };

describe("an arm's estimated score on a case", () => {
  it("is its mean live reward when the case's run was never scored", () => {
    expect(estimateCell(quadratics, arm, 75)).toEqual({
      caseId: "case-1",
      caseTitle: "Quadratics",
      armId: "arm-base",
      armSlug: "baseline",
      rubricScore: 75,
      passed: true,
      notes: "Estimate from past results, no arm was run",
    });
  });

  it("also counts what the case's own run scored, and passes by the factory's mark", () => {
    // 60 * 0.45 + 75 * 0.55
    expect(estimateCell({ ...quadratics, baseline_score: 60 }, arm, 75)).toMatchObject({ rubricScore: 68.3, passed: false });
    expect(estimateCell({ ...quadratics, baseline_score: 0 }, { ...arm, reward_sum: 0 }, 75).rubricScore).toBe(0);
    expect(estimateCell({ ...quadratics, baseline_score: 100 }, { ...arm, reward_sum: 10 }, 75).rubricScore).toBe(100);
  });
});

describe("arms compared by their estimates", () => {
  const compare = (arms: ReadonlyArray<EstimatedArm>, baselineArmId: string | null = null) =>
    computeBenchmarkComparison(arms.map((one) => estimateCell(quadratics, one, 75)), baselineArmId, []);

  it("rank by score, with their distance from the baseline", () => {
    const matrix = compare([arm, { ...arm, id: "arm-new", slug: "new", reward_sum: 9 }], "arm-base");
    expect(matrix.winnerArmId).toBe("arm-new");
    expect(matrix.armSummaries).toMatchObject([
      { armId: "arm-new", avgScore: 90, deltaVsBaseline: 15, isWinner: true, isBaseline: false },
      { armId: "arm-base", avgScore: 75, deltaVsBaseline: 0, isWinner: false, isBaseline: true },
    ]);
  });

  it("are compared with the first one when the baseline is not among them, and it is said which one that was to be", () => {
    const arms = [arm, { ...arm, id: "arm-new", slug: "new", reward_sum: 9 }];
    expect(compare(arms, "arm-gone")).toMatchObject({ baselineArmId: "arm-base", missingBaselineArmId: "arm-gone", armSummaries: [{ armId: "arm-new", deltaVsBaseline: 15 }, { armId: "arm-base", isBaseline: true }] });
    // Nothing is missing where the baseline was compared, or none was ever chosen.
    expect(compare(arms, "arm-new")).not.toHaveProperty("missingBaselineArmId");
    expect(compare(arms)).not.toHaveProperty("missingBaselineArmId");
  });

  it("have the same score when their means are the same, whatever their ids, and the first one wins", () => {
    const twins = ["arm-1", "arm-2", "arm-3"].map((id) => ({ ...arm, id, slug: id }));
    expect(new Set(compare(twins).armSummaries.map(({ avgScore }) => avgScore))).toEqual(new Set([75]));
    expect(compare(twins).winnerArmId).toBe("arm-1");
    expect(compare([...twins].reverse()).winnerArmId).toBe("arm-3");
  });
});
