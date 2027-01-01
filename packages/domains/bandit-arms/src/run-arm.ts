/**
 * The arm a generated run (schedule, webhook, queue push, child run) uses, and the config it
 * carries so the worker applies that arm's treatment, what a run counts for its arm, and the arm reads
 * and the change of status that benchmarks need. Takes the caller's Drizzle handle to join its transaction.
 */
import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import { Schema } from "effect";
import { factoryRuns } from "@domains/factory-runs/schema";
import { type ControlPlaneSqlite, parseJsonObject, round3 } from "@factorify/runtime";
import { ArmRoleSchema, type TwoLevelArmState } from "./arm-schema";
import { type SelectedArm, selectOuterLoopArm } from "./evaluation-design";
import type { Pacing } from "./pacing";
import type { ArmPacing } from "./pacing-schema";
import { banditArms } from "./schema";

const ARM = {
  id: banditArms.id,
  slug: banditArms.slug,
  status: banditArms.status,
  config_json: banditArms.config_json,
  trials: banditArms.trials,
  reward_sum: banditArms.reward_sum,
};
type FactoryArm = Pick<typeof banditArms.$inferSelect, keyof typeof ARM>;

/** The arm of a factory that a run names by its id or its slug. */
export const armNamed = (factoryId: string, armRef: string) => and(eq(banditArms.factory_id, factoryId), or(eq(banditArms.id, armRef), eq(banditArms.slug, armRef)));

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
  return {
    id: arm.id,
    slug: arm.slug,
    role: Schema.is(ArmRoleSchema)(role) ? role : "baseline",
    version: 1,
    status: arm.status === "candidate" || arm.status === "retired" ? arm.status : "active",
    alpha: 1 + Math.max(0, arm.reward_sum),
    beta: 1 + Math.max(0, arm.trials - arm.reward_sum),
    windowPosts: arm.trials,
  };
};

/** An arm has its minimum share of so many runs. */
const RUNS_THAT_SHARE = 100;

/**
 * The arms of the last runs of a factory that went to its active arms, the newest first. They count whatever became of
 * them: also while they are queued, so that one batch does not send every run to the same arm, and also when they ended
 * without being a trial. They go by the order they were stored in, as the clock may have been put back.
 */
const recentArms = (db: ControlPlaneSqlite, factoryId: string): ReadonlyArray<string> => {
  const active = db.select({ id: banditArms.id }).from(banditArms).where(and(eq(banditArms.factory_id, factoryId), eq(banditArms.status, "active")));
  return db
    .select({ armId: factoryRuns.arm_id })
    .from(factoryRuns)
    .where(and(eq(factoryRuns.factory_id, factoryId), inArray(factoryRuns.arm_id, active)))
    .orderBy(desc(sql`rowid`))
    .limit(RUNS_THAT_SHARE)
    .all()
    .map(({ armId }) => armId);
};

interface ChosenArm extends SelectedArm {
  readonly config: Schema.JsonObject;
  /** Absent while pacing is off. */
  readonly pacing?: ArmPacing;
}

/**
 * The arm that a run of this factory gets when nobody names one, or null when it has no active arm: the
 * outer-loop bandit (share floor, then Thompson sampling) among the active arms, under pacing when that is on.
 * This is the only place where the control plane chooses an arm. Without a seed each choice is a draw of its own:
 * many runs of one batch are queued in the same millisecond, so the time would give them all one arm.
 */
export const chooseArm = (
  db: ControlPlaneSqlite,
  factoryId: string,
  pacing: Pacing,
  { seed = Math.floor(Math.random() * 2 ** 32), ...options }: { readonly seed?: number | undefined; readonly minShareFloor?: number | undefined } = {},
  recent = recentArms(db, factoryId),
): ChosenArm | null => {
  const rows = db
    .select(ARM)
    .from(banditArms)
    .where(and(eq(banditArms.factory_id, factoryId), eq(banditArms.status, "active")))
    .all();
  const arms = rows.map((arm) => ({ ...toBanditState(arm), windowPosts: recent.filter((id) => id === arm.id).length }));
  const usual = selectOuterLoopArm({ ...options, arms, seed });
  if (!usual) return null;
  const configOf = ({ arm: { id } }: SelectedArm) => parseJsonObject(rows.find((row) => row.id === id)?.config_json);
  if (!pacing.isOn) return { ...usual, config: configOf(usual) };

  const multipliers = new Map(rows.map((arm) => [arm.id, pacing.multiplierOf({ ...arm, factory_id: factoryId })]));
  const selected = selectOuterLoopArm({ ...options, arms, seed, multipliers }) ?? usual;
  const atReserve = arms.filter(({ id }) => multipliers.get(id) === 0).map(({ id }) => id);
  const did: ArmPacing =
    atReserve.length === arms.length
      ? { multiplier: 1, leftOut: [], allAtReserve: true }
      : {
          multiplier: round3(multipliers.get(selected.arm.id) ?? 1),
          leftOut: atReserve,
          ...(selected.arm.id === usual.arm.id ? {} : { insteadOf: usual.arm.id }),
        };
  return { ...selected, config: configOf(selected), pacing: did };
};

/** The arm of a run, with its config. */
interface RunArm {
  readonly armId: string;
  readonly config: Schema.JsonObject;
  /** Why it is this one, for the run's manifest. */
  readonly why: { readonly armSelectionReason: string; readonly armPacing?: ArmPacing };
}

const resolveRunArmWith = (
  db: ControlPlaneSqlite,
  factoryId: string,
  armRef: string,
  pacing: Pacing,
  opts: { readonly seed?: number | undefined; readonly recent?: ReadonlyArray<string> | undefined } = {},
): RunArm => {
  if (armRef !== "auto") {
    const pinned = armRef === "default" ? undefined : db.select(ARM).from(banditArms).where(armNamed(factoryId, armRef)).get();
    return { armId: pinned?.id ?? armRef, config: parseJsonObject(pinned?.config_json), why: { armSelectionReason: "pinned" } };
  }
  const chosen = chooseArm(db, factoryId, pacing, { seed: opts.seed }, opts.recent);
  if (!chosen) return { armId: "default", config: {}, why: { armSelectionReason: "fallback-no-active-arms" } };
  return {
    armId: chosen.arm.id,
    config: chosen.config,
    why: { armSelectionReason: chosen.reason, ...(chosen.pacing ? { armPacing: chosen.pacing } : {}) },
  };
};

/**
 * The arm a new run uses, whichever way the run is created: "auto" leaves the choice to `chooseArm`, an id
 * or slug pins that arm, which pacing never changes, and anything else is kept as it was given.
 */
export const resolveRunArm = (
  db: ControlPlaneSqlite,
  factoryId: string,
  armRef: string,
  pacing: Pacing,
  seed?: number,
): RunArm => resolveRunArmWith(db, factoryId, armRef, pacing, { seed });

/**
 * The arms of many new runs, for a caller that queues a run with each before it asks for the next, in one transaction.
 * The last runs are read once, and those handed out here are put before them: a factory may have thousands.
 */
export const runArms = (db: ControlPlaneSqlite, factoryId: string, armRef: string, pacing: Pacing): (() => RunArm) => {
  let recent = armRef === "auto" ? recentArms(db, factoryId) : [];
  return () => {
    const arm = resolveRunArmWith(db, factoryId, armRef, pacing, { recent });
    recent = [arm.armId, ...recent].slice(0, RUNS_THAT_SHARE);
    return arm;
  };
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
      successes: sql`${banditArms.successes} + ${run.armReward !== null && run.passed ? 1 : 0}`,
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
 * The evidence of an arm with only this many of its trials, which are whole. The rest keeps its ratio to them, so there are
 * never more successes or rewards than trials, and a success costs what it did.
 */
export const withTrials = ({ trials, successes, rewardSum, costMillicents }: ArmEvidence, left: number): ArmEvidence => {
  const ratio = trials > 0 ? left / trials : 0;
  return {
    trials: left,
    successes: Math.min(left, Math.round(successes * ratio)),
    rewardSum: Math.min(left, Math.round(rewardSum * ratio * 10_000) / 10_000),
    costMillicents: Math.round(costMillicents * ratio),
  };
};

/** The part of an arm's evidence that some of its runs brought. Decay leaves an arm with less than its runs earned, so the part is a share of what is left. */
export const shareOfEvidence = (evidence: ArmEvidence, share: number): ArmEvidence => ({
  ...withTrials(evidence, Math.round(evidence.trials * share)),
  costMillicents: Math.round(evidence.costMillicents * share),
});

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
