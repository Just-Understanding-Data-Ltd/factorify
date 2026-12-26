/** A factory's arms, for whoever looks after them: list, add, switch on or off, and let old trials count for less. */
import { and, desc, eq } from "drizzle-orm";
import { Effect, Equal } from "effect";
import { attempt, type ControlPlaneError, type ControlPlaneSqlite, inTransaction, newId, parseJsonObject, refuse } from "@factorify/runtime";
import type { TwoLevelArmState } from "./arm-schema";
import { withFallbacksOf } from "./fallbacks";
import { armNamed, setArmStatus, withTrials } from "./run-arm";
import { banditArms } from "./schema";

export type BanditArmRow = typeof banditArms.$inferSelect;

/**
 * Add an arm unless there is one with its id, which keeps its status, settings and trials, and only takes over who answers
 * when its model has no room left. Joins the caller's transaction.
 */
export const addArm = (
  db: ControlPlaneSqlite,
  arm: Pick<BanditArmRow, "id" | "factory_id" | "slug" | "status" | "config_json" | "updated_at">,
): void => {
  const stored = db.select().from(banditArms).where(and(eq(banditArms.id, arm.id), eq(banditArms.factory_id, arm.factory_id))).get();
  if (!stored) {
    db.insert(banditArms).values(arm).onConflictDoNothing({ target: banditArms.id }).run();
    return;
  }
  const before = parseJsonObject(stored.config_json);
  const after = withFallbacksOf(before, parseJsonObject(arm.config_json));
  if (Equal.equals(before, after)) return;
  db.update(banditArms).set({ config_json: JSON.stringify(after) }).where(eq(banditArms.id, arm.id)).run();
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
      const at = new Date().toISOString();
      for (const arm of arms) {
        // Rounding alone left an arm with 10 or fewer trials unchanged at 0.95, so below a factor
        // of 1 every arm with trials loses at least one.
        const rounded = Math.round(arm.trials * factor);
        const { trials, successes, rewardSum, costMillicents } = withTrials(
          { ...arm, rewardSum: arm.reward_sum, costMillicents: arm.total_cost_millicents },
          factor < 1 && arm.trials > 0 ? Math.min(rounded, arm.trials - 1) : rounded,
        );
        tx.update(banditArms)
          .set({ trials, successes, reward_sum: rewardSum, total_cost_millicents: costMillicents, updated_at: at })
          .where(eq(banditArms.id, arm.id))
          .run();
      }
      return { updatedArms: arms.length, decayFactor: factor };
    }),
});

export type Arms = ReturnType<typeof makeArms>;
