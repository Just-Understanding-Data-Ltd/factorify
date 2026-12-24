import { Array as Arr, Order } from "effect";
import { round3 } from "@factorify/runtime";
import type { BetaCredibleInterval, TwoLevelArmState } from "./arm-schema";
import { makePrng, sampleBeta } from "./sampling";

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

/** What the choice of an arm goes by. */
export interface ArmSelection {
  readonly arms: ReadonlyArray<TwoLevelArmState>;
  readonly minShareFloor?: number | undefined;
  /** The same seed makes the same choice between the same arms. */
  readonly seed?: number | undefined;
  /** What the draws of arms are multiplied by, by their ids: 1 for one that is not here. An arm with 0 is left out while another can be chosen. */
  readonly multipliers?: ReadonlyMap<string, number>;
}

export interface SelectedArm {
  readonly arm: TwoLevelArmState;
  /** It was short of its share, or its draw was the highest. */
  readonly reason: "floor" | "thompson";
  readonly draw: number;
}

/** Thompson sampling in which an arm below its minimum share of posts (10%) goes first, so none starves early. */
export const selectOuterLoopArm = ({ arms, minShareFloor = 0.1, seed = Date.now(), multipliers = new Map() }: ArmSelection): SelectedArm | null => {
  const active = arms.filter((a) => a.status === "active");
  // Queues never stop, so when every arm would be left out the choice is made as if nothing was multiplied.
  const canChoose = active.some(({ id }) => multipliers.get(id) !== 0);
  const multiplierOf = ({ id }: TwoLevelArmState): number => (canChoose ? (multipliers.get(id) ?? 1) : 1);
  const [first, ...rest] = active.filter((arm) => multiplierOf(arm) > 0);
  if (first === undefined) return null;

  const requestedFloor = Number.isFinite(minShareFloor) ? minShareFloor : 0.1;
  const minShare = Math.max(0, Math.min(0.25, 1 / active.length, requestedFloor));
  // Those that are left out count here too: whether an arm is short of its share does not depend on them.
  const totalPosts = active.reduce((acc, a) => acc + a.windowPosts, 0);
  if (totalPosts === 0) return { arm: first, reason: "floor", draw: 0.5 };
  const [due] = [first, ...rest].filter((a) => a.windowPosts / totalPosts < minShare).sort((a, b) => a.windowPosts - b.windowPosts);
  if (due !== undefined) return { arm: due, reason: "floor", draw: computeBetaCredibleInterval95(due.alpha, due.beta).mean };

  // Every arm is drawn for, in order, before any is left out or multiplied: the same seed then means the same draws.
  const rng = makePrng(seed);
  const draws = new Map(active.map((arm) => [arm.id, sampleBeta(arm.alpha, arm.beta, rng)]));
  const drawOf = ({ id }: TwoLevelArmState): number => draws.get(id) ?? 0;
  // Of two that drew the same, the first.
  const best = Arr.max([first, ...rest], Order.mapInput(Order.Number, (arm) => drawOf(arm) * multiplierOf(arm)));
  return { arm: best, reason: "thompson", draw: round3(drawOf(best)) };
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
