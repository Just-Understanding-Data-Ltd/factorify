import { argMax, makePrng, round3, sampleBeta } from "./sampling";

export type ArmRole = "baseline" | "mipro" | "gepa" | "explore";

export interface TwoLevelArmState {
  readonly id: string;
  readonly slug: string;
  readonly role: ArmRole;
  readonly version: number;
  readonly status: "active" | "candidate" | "retired";
  /** Effective Beta parameters: alpha = 1 + hits, beta = 1 + misses (subject to weekly 0.95 decay). */
  readonly alpha: number;
  readonly beta: number;
  readonly windowPosts: number;
}

export interface BetaCredibleInterval {
  readonly mean: number;
  readonly ciLow: number;
  readonly ciHigh: number;
}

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

/**
 * Which arms to retire and which are ready for a new version. An arm is left alone for its first
 * `freezeWindowPosts` posts; after that it is retired when its whole 95% interval is below the leader's.
 */
export const evaluateKillAndSpawn = (params: {
  readonly arms: ReadonlyArray<TwoLevelArmState>;
  readonly freezeWindowPosts?: number;
}): {
  readonly leaderArmId: string | null;
  readonly retireArmIds: ReadonlyArray<string>;
  readonly readyForInnerUpgradeIds: ReadonlyArray<string>;
  readonly intervals: Readonly<Record<string, BetaCredibleInterval>>;
} => {
  const freezeWindow = params.freezeWindowPosts ?? 20;
  const active = params.arms.filter((a) => a.status === "active");
  const intervals: Record<string, BetaCredibleInterval> = {};
  for (const arm of active) {
    intervals[arm.id] = computeBetaCredibleInterval95(arm.alpha, arm.beta);
  }
  const mature = active.filter((a) => a.windowPosts >= freezeWindow);
  const [leader] = [...(mature.length > 0 ? mature : active)].sort(
    (a, b) => (intervals[b.id]?.mean ?? 0) - (intervals[a.id]?.mean ?? 0),
  );
  if (leader === undefined) {
    return { leaderArmId: null, retireArmIds: [], readyForInnerUpgradeIds: [], intervals };
  }
  const leaderCiLow = intervals[leader.id]?.ciLow ?? 0;

  const retireArmIds = mature
    .filter((a) => a.id !== leader.id && (intervals[a.id]?.ciHigh ?? 1) < leaderCiLow)
    .map((a) => a.id);

  const readyForInnerUpgradeIds = mature
    .filter((a) => !retireArmIds.includes(a.id))
    .map((a) => a.id);

  return {
    leaderArmId: leader.id,
    retireArmIds,
    readyForInnerUpgradeIds,
    intervals,
  };
};
