/** A factory's arms, for whoever looks after them: list, add, switch on or off, and let old trials count for less. */
import { and, desc, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { attempt, type ControlPlaneError, type ControlPlaneSqlite, inTransaction, newId, refuse } from "@factorify/runtime";
import type { TwoLevelArmState } from "./arm-schema";
import { armNamed, setArmStatus } from "./run-arm";
import { banditArms } from "./schema";

export type BanditArmRow = typeof banditArms.$inferSelect;

/** Add an arm unless there is one with its id, which keeps its status, settings and trials. Joins the caller's transaction. */
export const addArm = (
  db: ControlPlaneSqlite,
  arm: Pick<BanditArmRow, "id" | "factory_id" | "slug" | "status" | "config_json" | "updated_at">,
): void => {
  db.insert(banditArms).values(arm).onConflictDoNothing({ target: banditArms.id }).run();
};

export const makeArms = (db: ControlPlaneSqlite) => ({
  /** The arms of one factory, or of all of them, the one that earned most first within its factory. */
  list: (factoryId?: string): Effect.Effect<ReadonlyArray<BanditArmRow>, ControlPlaneError> =>
    attempt("all", () =>
      db
        .select()
        .from(banditArms)
        .where(factoryId ? eq(banditArms.factory_id, factoryId) : undefined)
        .orderBy(banditArms.factory_id, desc(banditArms.reward_sum))
        .all(),
    ),

  /** The arm that a run of this factory was made with, by the id or the slug that the run has. */
  find: (factoryId: string, armRef: string): Effect.Effect<BanditArmRow | undefined, ControlPlaneError> =>
    attempt("get", () => db.select().from(banditArms).where(armNamed(factoryId, armRef)).get()),

  /** A run may name its arm, so a name that finds another arm of the factory is refused. */
  create: (arm: {
    readonly factoryId: string;
    readonly slug: string;
    readonly status: "active" | "candidate";
    readonly parentArmId?: string;
    readonly optimizer?: string;
    readonly configJson: string;
  }): Effect.Effect<BanditArmRow, ControlPlaneError> =>
    inTransaction(db, (tx) => {
      const { factoryId, slug } = arm;
      if (tx.select({ id: banditArms.id }).from(banditArms).where(armNamed(factoryId, slug)).get()) {
        return refuse("conflict", `Factory "${factoryId}" already has an arm "${slug}". Give the new one another name`);
      }
      return tx
        .insert(banditArms)
        .values({
          id: newId("arm"),
          factory_id: factoryId,
          slug,
          status: arm.status,
          parent_arm_id: arm.parentArmId ?? null,
          optimizer: arm.optimizer ?? "operator",
          config_json: arm.configJson,
          updated_at: new Date().toISOString(),
        })
        .returning()
        .get();
    }),

  /** Whether there is such an arm. */
  setStatus: (armId: string, status: TwoLevelArmState["status"]): Effect.Effect<boolean, ControlPlaneError> =>
    attempt("run", () => setArmStatus(db, armId, status, new Date().toISOString())),

  /** Shrink the trials of active arms, so that what happened lately counts for more. The factor is kept between 0.5 and 1. */
  decay: (params: {
    readonly factoryId?: string;
    /** 0.95 unless told otherwise. */
    readonly decayFactor?: number | undefined;
  }): Effect.Effect<{ readonly updatedArms: number; readonly decayFactor: number }, ControlPlaneError> =>
    inTransaction(db, (tx) => {
      const factor = Math.max(0.5, Math.min(1, params.decayFactor ?? 0.95));
      const active = eq(banditArms.status, "active");
      const arms = tx
        .select()
        .from(banditArms)
        .where(params.factoryId ? and(active, eq(banditArms.factory_id, params.factoryId)) : active)
        .all();
      const update = tx
        .update(banditArms)
        .set({
          trials: sql.placeholder("trials"),
          successes: sql.placeholder("successes"),
          reward_sum: sql.placeholder("rewardSum"),
          updated_at: new Date().toISOString(),
        })
        .where(eq(banditArms.id, sql.placeholder("id")))
        .prepare();
      for (const arm of arms) {
        // Rounding alone left an arm with 10 or fewer trials unchanged at 0.95, so below a factor
        // of 1 every arm with trials loses at least one.
        const rounded = Math.round(arm.trials * factor);
        const trials = Math.max(0, factor < 1 && arm.trials > 0 ? Math.min(rounded, arm.trials - 1) : rounded);
        // Successes and rewards shrink by what the whole trials really lost, so their share stays the same and never passes 1.
        const ratio = arm.trials > 0 ? trials / arm.trials : 0;
        update.run({
          id: arm.id,
          trials,
          successes: Math.min(trials, Math.max(0, Math.round(arm.successes * ratio))),
          rewardSum: Math.min(trials, Math.max(0, Math.round(arm.reward_sum * ratio * 10000) / 10000)),
        });
      }
      return { updatedArms: arms.length, decayFactor: factor };
    }),
});

export type Arms = ReturnType<typeof makeArms>;
