import { eq } from "drizzle-orm";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { factoryRuns } from "./schema";

/** What the completion of an attempt reads of its run, or undefined for one that does not exist. */
export const findCompletingRun = (db: ControlPlaneSqlite, runId: string) =>
  db
    .select({
      factory_id: factoryRuns.factory_id,
      queue_id: factoryRuns.queue_id,
      arm_id: factoryRuns.arm_id,
      attempts: factoryRuns.attempts,
      rubric_score: factoryRuns.rubric_score,
    })
    .from(factoryRuns)
    .where(eq(factoryRuns.id, runId))
    .get();
