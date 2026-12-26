import { correctArmReward } from "@domains/bandit-arms";
import { countedArm, type FactoryRunRow, settleRunReward } from "@domains/factory-runs";
import type { ControlPlaneSqlite } from "@factorify/runtime";

/** Put a run's reward and its arm's right, in the transaction in which a person judged the run or `metricKey` of it was recorded. */
export const settleReward = (
  db: ControlPlaneSqlite,
  run: Pick<FactoryRunRow, "id" | "factory_id" | "arm_id" | "counted_arm_id">,
  { at, metricKey }: { readonly at: string; readonly metricKey?: string },
): void => {
  const factoryId = run.factory_id;
  const change = settleRunReward(db, { runId: run.id, factoryId, metricKey });
  if (change !== 0) correctArmReward(db, { factoryId, armId: countedArm(run), change, at });
};
