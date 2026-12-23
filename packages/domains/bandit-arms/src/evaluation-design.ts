import type { BetaCredibleInterval, TwoLevelArmState } from "./arm-schema";
import { argMax, makePrng, round3, sampleBeta } from "./sampling";

/** 95% credible interval for Beta(alpha, beta). */
export const computeBetaCredibleInterval95 = (alpha: number, beta: number): BetaCredibleInterval => {
  const a = Math.max(1, alpha);
  const b = Math.max(1, beta);
  const sum = a + b;
  const mean = a / sum;
  const variance = (a * b) / (sum * sum * (sum + 1));
  const halfWidth = 1.96 * Math.sqrt(variance);
  return {
    mean: round3(mean),
    ciLow: Math.max(0, round3(mean - halfWidth)),
    ciHigh: Math.min(1, round3(mean + halfWidth)),
  };
};

/** Thompson sampling in which an arm below its minimum share of posts (10%) goes first, so none starves early. */
export const selectOuterLoopArm = (params: {
  readonly arms: ReadonlyArray<TwoLevelArmState>;
  readonly minShareFloor?: number;
  readonly seed?: number;
}): { readonly arm: TwoLevelArmState; readonly reason: "floor" | "thompson"; readonly draw: number } | null => {
  const active = params.arms.filter((a) => a.status === "active");
  const [firstActive, ...restActive] = active;
  if (firstActive === undefined) return null;

  const requestedFloor =
    params.minShareFloor !== undefined && Number.isFinite(params.minShareFloor) ? params.minShareFloor : 0.1;
  const minShare = Math.max(0, Math.min(0.25, 1 / Math.max(1, active.length), requestedFloor));
  const totalPosts = active.reduce((acc, a) => acc + a.windowPosts, 0);

  if (totalPosts > 0) {
    const [pick] = active
      .filter((a) => a.windowPosts / totalPosts < minShare)
      .sort((a, b) => a.windowPosts - b.windowPosts);
    if (pick !== undefined) {
      return { arm: pick, reason: "floor", draw: computeBetaCredibleInterval95(pick.alpha, pick.beta).mean };
    }
  } else {
    return { arm: firstActive, reason: "floor", draw: 0.5 };
  }

  const rng = makePrng(params.seed ?? Date.now());
  const { best, bestScore: bestDraw } = argMax(firstActive, restActive, (arm) =>
    sampleBeta(arm.alpha, arm.beta, rng),
  );
  return { arm: best, reason: "thompson", draw: round3(bestDraw) };
};

/** How many runs an arm must have had before it may be retired. */
const RUNS_BEFORE_RETIRING = 20;

/** The best arm of a factory, and which to retire: those with enough runs whose whole 95% interval is below the leader's. */
export const judgeArms = (
  arms: ReadonlyArray<TwoLevelArmState>,
): { readonly leaderArmId: string | null; readonly retireArmIds: ReadonlyArray<string> } => {
  const active = arms.filter((a) => a.status === "active").map(({ id, alpha, beta, windowPosts }) => ({ id, windowPosts, ...computeBetaCredibleInterval95(alpha, beta) }));
  const mature = active.filter((a) => a.windowPosts >= RUNS_BEFORE_RETIRING);
  const [leader] = [...(mature.length > 0 ? mature : active)].sort((a, b) => b.mean - a.mean);
  if (leader === undefined) return { leaderArmId: null, retireArmIds: [] };
  return { leaderArmId: leader.id, retireArmIds: mature.filter((a) => a.ciHigh < leader.ciLow).map((a) => a.id) };
};
