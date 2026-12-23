/** What each factory is, as its vertical declares it, and who a person wants to approve its work. */
import { and, eq, notInArray } from "drizzle-orm";
import { type Effect, Option, Schema } from "effect";
import { BUILT_IN_FACTORIES } from "@domains/factory-runs/api";
import { attempt, type ControlPlaneError, type ControlPlaneSqlite } from "@factorify/runtime";
import { ApprovalModeSchema, type Improve, ImproveSchema, type RewardFormula, RewardFormulaSchema, SupervisorSchema, type SupervisorSettings } from "@factorify/sdk/factory-settings";
import type { ApprovalRule, FactoryApproval } from "./factory-schema";
import { factories } from "./schema";

export type FactoryRow = typeof factories.$inferSelect;

/** A factory that people work with, and not one of Factorify's own. */
const isTheirs = notInArray(factories.id, [...BUILT_IN_FACTORIES]);

/** What is not the vertical's to change. */
type NotDeclared = "chosen_approval_mode" | "chosen_auto_approve_min_score";

/**
 * Store a factory as its vertical declares it. Joins the caller's transaction. Every column has to be
 * given, or one left out would keep its old value.
 */
export const upsertFactory = (db: ControlPlaneSqlite, factory: Omit<FactoryRow, NotDeclared>): void => {
  db.insert(factories).values(factory).onConflictDoUpdate({ target: factories.id, set: factory }).run();
};

const isApprovalMode = Schema.is(ApprovalModeSchema);

/** A rule as it is stored. Where the word is none that is known, a person approves, as for a run. */
const storedRule = (mode: string, minScore: number | null): ApprovalRule =>
  isApprovalMode(mode) ? { mode, minScore: mode === "auto_approve" ? minScore : null } : { mode: "needs_human_approve", minScore: null };

/** Who approves a factory's work: whom a person chose, or else whom its vertical names. Runs go by the same (`findWorkflowRun`). */
export const approvalOf = (
  factory: Pick<FactoryRow, "approval_mode" | "auto_approve_min_score" | "chosen_approval_mode" | "chosen_auto_approve_min_score">,
): FactoryApproval => {
  const byCode = storedRule(factory.approval_mode, factory.auto_approve_min_score);
  const chosen = factory.chosen_approval_mode === null ? undefined : storedRule(factory.chosen_approval_mode, factory.chosen_auto_approve_min_score);
  return { ...(chosen ?? byCode), isChosen: chosen !== undefined, byCode };
};

const decodeReward = Schema.decodeUnknownOption(Schema.fromJsonString(RewardFormulaSchema));
const decodeImprove = Schema.decodeUnknownOption(Schema.fromJsonString(ImproveSchema));
const decodeSupervisor = Schema.decodeUnknownOption(Schema.fromJsonString(SupervisorSchema));

/** What a finished run earns its arm, where its vertical says so. */
export const rewardOf = ({ reward_json }: Pick<FactoryRow, "reward_json">): RewardFormula | undefined => Option.getOrUndefined(decodeReward(reward_json));

/** What it lets proposals improve, if anything. */
export const improveOf = ({ improve_json }: Pick<FactoryRow, "improve_json">): Improve | undefined => Option.getOrUndefined(decodeImprove(improve_json));

/** Who looks after it, if anybody. */
export const supervisorOf = ({ supervisor_json }: Pick<FactoryRow, "supervisor_json">): SupervisorSettings | undefined => Option.getOrUndefined(decodeSupervisor(supervisor_json));

/** Keep who a person wants to approve a factory's work, or without a `rule` go back to its vertical's. Whether people work with such a factory. */
export const chooseApproval = (db: ControlPlaneSqlite, factoryId: string, rule: ApprovalRule | undefined): boolean =>
  Number(
    db
      .update(factories)
      .set({ chosen_approval_mode: rule?.mode ?? null, chosen_auto_approve_min_score: rule?.minScore ?? null })
      .where(and(eq(factories.id, factoryId), isTheirs))
      .run().changes,
  ) > 0;

export const makeFactoryDefinitions = (db: ControlPlaneSqlite) => ({
  /** Every factory that people work with. */
  list: (): Effect.Effect<ReadonlyArray<FactoryRow>, ControlPlaneError> =>
    attempt("all", () => db.select().from(factories).where(isTheirs).orderBy(factories.id).all()),

  find: (id: string): Effect.Effect<FactoryRow | undefined, ControlPlaneError> =>
    attempt("get", () => db.select().from(factories).where(eq(factories.id, id)).get()),
});

export type FactoryDefinitions = ReturnType<typeof makeFactoryDefinitions>;
