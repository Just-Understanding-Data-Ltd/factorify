/**
 * The arm a generated run (schedule, webhook, queue push, child run) uses, and the config it
 * carries so the worker applies that arm's treatment, what a run counts for its arm, and the arm reads
 * and the change of status that benchmarks need. Takes the caller's Drizzle handle to join its transaction.
 */
import { and, desc, eq, or, sql } from "drizzle-orm";
import type { Schema } from "effect";
import { inFlightRunsByArm } from "@domains/factory-runs";
import { type ControlPlaneSqlite, parseJsonObject } from "@factorify/runtime";
import type { TwoLevelArmState } from "./arm-schema";
import { selectOuterLoopArm } from "./evaluation-design";
import { banditArms } from "./schema";

const ARM = {
  id: banditArms.id,
  slug: banditArms.slug,
  status: banditArms.status,
  config_json: banditArms.config_json,
  trials: banditArms.trials,
  reward_sum: banditArms.reward_sum,
};
export type FactoryArm = Pick<typeof banditArms.$inferSelect, keyof typeof ARM>;

/** The arm of a factory that a run names by its id or its slug. */
const armNamed = (factoryId: string, armRef: string) => and(eq(banditArms.factory_id, factoryId), or(eq(banditArms.id, armRef), eq(banditArms.slug, armRef)));

/** A stable 32-bit seed from a key, so one delivery or schedule slot always samples the same way. */
export const seedFromKey = (key: string): number => {
  let h = 2166136261;
  for (let i = 0; i < key.length; i += 1) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
};

/** A control-plane arm row as the two-level bandit sees it: role from its config, Beta posterior from its trials. */
export const toBanditState = (arm: FactoryArm): TwoLevelArmState => {
  const role = parseJsonObject(arm.config_json)["role"];
  const armRole: TwoLevelArmState["role"] =
    role === "baseline" || role === "gepa" || role === "mipro" || role === "explore" ? role : "baseline";
  return {
    id: arm.id,
    slug: arm.slug,
    role: armRole,
    version: 1,
    status: arm.status === "candidate" || arm.status === "retired" ? arm.status : "active",
    alpha: 1 + Math.max(0, arm.reward_sum),
    beta: 1 + Math.max(0, arm.trials - arm.reward_sum),
    windowPosts: arm.trials,
  };
};

/**
 * A pinned arm of this factory, found by id or slug, with its config (the run's treatment).
 * "default", "auto" and unknown arms give undefined.
 */
const lookupPinnedArm = (
  db: ControlPlaneSqlite,
  factoryId: string,
  armRef: string,
): { readonly id: string; readonly config: Schema.JsonObject } | undefined => {
  if (armRef === "default" || armRef === "auto") return undefined;
  const row = db.select({ id: banditArms.id, config_json: banditArms.config_json }).from(banditArms).where(armNamed(factoryId, armRef)).limit(1).get();
  return row ? { id: row.id, config: parseJsonObject(row.config_json) } : undefined;
};

/**
 * The arm an `auto` run uses: the factory's active arms sampled by the outer-loop bandit (share
 * floor, then Thompson sampling), or "default" when the factory has no active arm.
 */
const pickAutoArm = (
  db: ControlPlaneSqlite,
  factoryId: string,
  seed?: number,
): { readonly armId: string; readonly config: Schema.JsonObject; readonly reason: string } => {
  const arms = db
    .select(ARM)
    .from(banditArms)
    .where(and(eq(banditArms.factory_id, factoryId), eq(banditArms.status, "active")))
    .all();
  // Runs already handed out but not finished count toward each arm's share, so one batch (or
  // several ticks before anything completes) does not send every run to the same arm.
  const inFlight = inFlightRunsByArm(db, factoryId);
  const states = arms.map((arm) => {
    const state = toBanditState(arm);
    return { ...state, windowPosts: state.windowPosts + (inFlight.get(arm.id) ?? 0) };
  });
  const sampled =
    states.length > 0 ? selectOuterLoopArm({ arms: states, ...(seed !== undefined ? { seed } : {}) }) : null;
  if (!sampled) return { armId: "default", config: {}, reason: "fallback-no-active-arms" };
  const matched = arms.find((arm) => arm.id === sampled.arm.id);
  return { armId: sampled.arm.id, config: parseJsonObject(matched?.config_json), reason: sampled.reason };
};

/**
 * The arm a new run uses, with its config, whichever way the run is created: "auto" samples the
 * factory's active arms, an id or slug pins that arm, and anything else is kept as it was given.
 */
export const resolveRunArm = (
  db: ControlPlaneSqlite,
  factoryId: string,
  armRef: string,
  seed?: number,
): { readonly armId: string; readonly config: Schema.JsonObject; readonly reason: string } => {
  if (armRef === "auto") return pickAutoArm(db, factoryId, seed);
  const pinned = lookupPinnedArm(db, factoryId, armRef);
  return { armId: pinned?.id ?? armRef, config: pinned?.config ?? {}, reason: "pinned" };
};

/** Every arm of a factory with its live trials, by status (active, candidate, retired), then most tried first. */
export const listFactoryArms = (db: ControlPlaneSqlite, factoryId: string): ReadonlyArray<FactoryArm> =>
  db.select(ARM).from(banditArms).where(eq(banditArms.factory_id, factoryId)).orderBy(banditArms.status, desc(banditArms.trials)).all();

/** The factory an arm belongs to, or undefined when there is no such arm. */
export const findArmFactoryId = (db: ControlPlaneSqlite, armId: string): string | undefined =>
  db.select({ factoryId: banditArms.factory_id }).from(banditArms).where(eq(banditArms.id, armId)).get()?.factoryId;

/** Only an active arm is in the live rotation. Whether a row changed: false when there is no such arm. */
export const setArmStatus = (db: ControlPlaneSqlite, armId: string, status: TwoLevelArmState["status"], at: string): boolean =>
  Number(db.update(banditArms).set({ status, updated_at: at }).where(eq(banditArms.id, armId)).run().changes) > 0;

/** Put right the reward an arm (by id or slug) was given for a run that more is known of since it passed. */
export const correctArmReward = (
  db: ControlPlaneSqlite,
  run: { readonly factoryId: string; readonly armId: string; readonly change: number; readonly at: string },
): void => {
  db.update(banditArms)
    .set({ reward_sum: sql`MIN(${banditArms.trials}, MAX(0, ${banditArms.reward_sum} + ${run.change}))`, updated_at: run.at })
    .where(armNamed(run.factoryId, run.armId))
    .run();
};

/** What a run that ended counts for its arm (by id or slug). */
interface ArmTrial {
  readonly factoryId: string;
  readonly armId: string;
  /** From 0 to 1; null for a run that is no trial of its arm. */
  readonly armReward: number | null;
  readonly passed: boolean;
  readonly at: string;
}

/** Count a run that ended for its arm. One that is no trial only says when the arm was last used. */
export const recordArmTrial = (db: ControlPlaneSqlite, run: ArmTrial): void => {
  db.update(banditArms)
    .set({
      trials: sql`${banditArms.trials} + ${run.armReward === null ? 0 : 1}`,
      successes: sql`${banditArms.successes} + ${run.passed ? 1 : 0}`,
      reward_sum: sql`${banditArms.reward_sum} + ${run.armReward ?? 0}`,
      updated_at: run.at,
    })
    .where(armNamed(run.factoryId, run.armId))
    .run();
};

/**
 * Take back what a run counted for its arm, because the run is done again: it is one trial, by how it
 * last ended. A run that was no trial takes nothing, and decay may have left less than it counted.
 */
export const takeBackArmTrial = (db: ControlPlaneSqlite, run: ArmTrial): void => {
  if (run.armReward === null) return;
  const trials = sql`MAX(0, ${banditArms.trials} - 1)`;
  db.update(banditArms)
    .set({
      trials,
      successes: sql`MIN(${trials}, MAX(0, ${banditArms.successes} - ${run.passed ? 1 : 0}))`,
      reward_sum: sql`MIN(${trials}, MAX(0, ${banditArms.reward_sum} - ${run.armReward}))`,
      updated_at: run.at,
    })
    .where(armNamed(run.factoryId, run.armId))
    .run();
};

/** What an arm has earned, as its row keeps it. */
export interface ArmEvidence {
  readonly trials: number;
  readonly successes: number;
  readonly rewardSum: number;
  readonly costMillicents: number;
}

/**
 * The part of an arm's evidence that some of its runs brought. Decay leaves an arm with less than its runs
 * earned, so the part is a share of what is left. As with decay, trials are whole, and the rest keeps its ratio to them.
 */
export const shareOfEvidence = ({ trials, successes, rewardSum, costMillicents }: ArmEvidence, share: number): ArmEvidence => {
  const part = Math.round(trials * share);
  const ratio = trials > 0 ? part / trials : 0;
  return {
    trials: part,
    successes: Math.min(part, Math.round(successes * ratio)),
    rewardSum: Math.min(part, Math.round(rewardSum * ratio * 10_000) / 10_000),
    costMillicents: Math.round(costMillicents * share),
  };
};

/** Add to an arm what runs counted for it on another control plane. */
export const addArmEvidence = (db: ControlPlaneSqlite, armId: string, { trials, successes, rewardSum, costMillicents }: ArmEvidence, at: string): void => {
  db.update(banditArms)
    .set({
      trials: sql`${banditArms.trials} + ${trials}`,
      successes: sql`${banditArms.successes} + ${successes}`,
      reward_sum: sql`${banditArms.reward_sum} + ${rewardSum}`,
      total_cost_millicents: sql`${banditArms.total_cost_millicents} + ${costMillicents}`,
      updated_at: at,
    })
    .where(eq(banditArms.id, armId))
    .run();
};
