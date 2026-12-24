import { takeBackArmTrial } from "@domains/bandit-arms";
import { applyRunReset, type FactoryEventEnvelope, type RunResetPlan } from "@domains/factory-runs";
import { type ControlPlaneError, type ControlPlaneSqlite, refuse } from "@factorify/runtime";

/** Queue a run again as planned, and take back what it had counted for its arm. Joins the caller's transaction, and answers the events to announce. */
export const resetRun = (
  db: ControlPlaneSqlite,
  plan: RunResetPlan,
  how: Parameters<typeof applyRunReset>[2],
): ReadonlyArray<FactoryEventEnvelope> | ControlPlaneError => {
  const reset = applyRunReset(db, plan, how);
  if (!reset.ok) return refuse(reset.code, reset.message);
  takeBackArmTrial(db, { ...plan, passed: plan.fromStatus === "passed", at: how.at });
  return [...reset.relatedEvents, reset.event];
};
