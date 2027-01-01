/** Leaf SQL expressions, row types and point queries shared across factory-runs modules. */
import { eq, sql } from "drizzle-orm";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { DEFAULT_PASS_MARK } from "@factorify/sdk/protocol";
import { factoryRuns, type workflowSignals } from "./schema";

export type WorkflowSignal = typeof workflowSignals.$inferSelect;

/**
 * SQL for the manifest of the factory_runs row in scope without the criteria of its rubric. They can be long, and
 * whoever lists runs does not read them.
 */
export const RUN_MANIFEST_IN_LIST_SQL =
  "CASE WHEN json_valid(factory_runs.manifest_json) THEN json_remove(factory_runs.manifest_json, '$.rubric.criteriaJson') ELSE factory_runs.manifest_json END";

/** SQL for the pass mark that a factory has now, given SQL for its id. `factoryPassMark` reads that of one. */
export const factoryPassThresholdSql = (factoryId: string): string =>
  `COALESCE((SELECT rb.pass_threshold FROM factories f JOIN rubrics rb ON rb.id = f.default_rubric_id WHERE f.id = ${factoryId}), ${DEFAULT_PASS_MARK})`;

/**
 * SQL for the pass mark of the factory_runs row in scope: the one it was created with, or that of its factory's
 * rubric for a run from before runs kept their own. A manifest that cannot be read must not make a list fail.
 */
export const RUN_PASS_THRESHOLD_SQL = `COALESCE(CASE WHEN json_valid(factory_runs.manifest_json) THEN json_extract(factory_runs.manifest_json, '$.rubric.passMark') END, ${factoryPassThresholdSql("factory_runs.factory_id")})`;

/**
 * SQL for "did the judge pass the factory_runs row in scope": its score reaches the pass mark and nothing blocks
 * it. NULL when nothing scored it. Annotations and the review queue's disagreement filter share it.
 */
export const RUN_AI_PASSED_SQL = `(CASE WHEN rubric_score IS NOT NULL THEN rubric_score >= ${RUN_PASS_THRESHOLD_SQL} AND COALESCE(blocker_count, 0) = 0 END)`;

/**
 * SQL for "a gate of the factory_runs row in scope waits for a reviewer". The human-approval
 * bucket of the run list and the queue overview both count it.
 */
export const RUN_HAS_PENDING_APPROVAL_SQL =
  "EXISTS (SELECT 1 FROM approval_gates ag WHERE ag.run_id = factory_runs.id AND ag.status = 'pending')";

/** A run's status, or null when the run does not exist. */
export const runStatus = (db: ControlPlaneSqlite, runId: string): string | null =>
  db.select({ status: factoryRuns.status }).from(factoryRuns).where(eq(factoryRuns.id, runId)).get()?.status ?? null;

/** The judge's verdict on a run: 1 when it passed the work, 0 when it did not, null when the run has no score or does not exist. */
export const runAiPassed = (db: ControlPlaneSqlite, runId: string): number | null =>
  db.select({ aiPassed: sql.raw(RUN_AI_PASSED_SQL).mapWith(Number) }).from(factoryRuns).where(eq(factoryRuns.id, runId)).get()?.aiPassed ?? null;
