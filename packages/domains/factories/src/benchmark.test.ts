import { describe, expect, it } from "vitest";
import { estimateReplayCellFromLiveArmMean, type ReplayArm, type ReplayCase } from "./benchmark";

const quadratics: ReplayCase = { id: "case-1", title: "Quadratics", input_sha256: "sha", baseline_score: null };
const baselineArm: ReplayArm = {
  id: "arm-base",
  slug: "baseline",
  status: "active",
  trials: 10,
  reward_sum: 7.5,
  config_json: '{"prompt":"v1"}',
};
const untriedArm: ReplayArm = {
  id: "arm-new",
  slug: "fresh",
  status: "candidate",
  trials: 0,
  reward_sum: 0,
  config_json: "{}",
};

describe("estimateReplayCellFromLiveArmMean", () => {
  // Pinned values: the estimate must not drift while it stands in for a real replay.
  it("blends the case baseline with the arm's live mean plus a hash jitter", () => {
    expect(estimateReplayCellFromLiveArmMean(quadratics, baselineArm, 75)).toEqual({
      caseId: "case-1",
      caseTitle: "Quadratics",
      armId: "arm-base",
      armSlug: "baseline",
      rubricScore: 81,
      passed: true,
      costMillicents: 4958,
      durationMs: 2555,
      notes: "Offline replay",
    });
  });

  it("gives an arm with no trials a made-up mean of 82", () => {
    const cell = estimateReplayCellFromLiveArmMean(quadratics, untriedArm, 75);
    expect(cell).toMatchObject({ rubricScore: 82.5, costMillicents: 6588, durationMs: 3709 });
    expect(cell.notes).toBe("Offline candidate replay (isolated from live bandit)");
    // 80 * 0.45 + 82 * 0.55 = 81.1, and the jitter is at most 4 points either way.
    expect(Math.abs(cell.rubricScore - 81.1)).toBeLessThanOrEqual(4);
  });

  it("is deterministic and keeps the score between 40 and 99.5", () => {
    expect(estimateReplayCellFromLiveArmMean(quadratics, baselineArm, 75)).toEqual(
      estimateReplayCellFromLiveArmMean(quadratics, baselineArm, 75),
    );
    const failing = { ...baselineArm, trials: 10, reward_sum: 0 };
    expect(estimateReplayCellFromLiveArmMean({ ...quadratics, baseline_score: 0 }, failing, 75).rubricScore).toBe(40);
    const perfect = { ...baselineArm, trials: 1, reward_sum: 5 };
    const best = estimateReplayCellFromLiveArmMean({ ...quadratics, baseline_score: 100 }, perfect, 75);
    expect(best).toMatchObject({ rubricScore: 99.5, passed: true });
  });
});
