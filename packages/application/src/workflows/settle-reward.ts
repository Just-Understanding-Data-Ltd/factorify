import { correctArmReward } from "@domains/bandit-arms";
import { type FactoryRunRow, settleRunReward } from "@domains/factory-runs";
import type { ControlPlaneSqlite } from "@factorify/runtime";

/** Put a run's reward and its arm's right, in the transaction in which a person judged the run or `metricKey` of it was recorded. */
export const settleReward = (
  db: ControlPlaneSqlite,
  { id: runId, factory_id: factoryId, arm_id: armId }: Pick<FactoryRunRow, "id" | "factory_id" | "arm_id">,
  { at, metricKey }: { readonly at: string; readonly metricKey?: string },
): void => {
  const change = settleRunReward(db, { runId, factoryId, metricKey });
  if (change !== 0) correctArmReward(db, { factoryId, armId, change, at });
};
