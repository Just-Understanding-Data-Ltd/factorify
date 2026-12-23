/**
 * Ending the runs that were made of stages, before workflows were code. Nothing carries them out any
 * more, so an open one ends failed and says so. Finished ones keep their history as it is.
 */
import { desc, inArray } from "drizzle-orm";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { closeAttempt } from "./run-attempts";
import { closeRunScope } from "./run-scope";
import { CLEAR_RUN_LEASE, transitionRun } from "./run-state-machine";
import { OPEN_RUN_STATUSES } from "./run-status";
import { pinnedWorkflow } from "./run-version-pin";
import { factoryRuns } from "./schema";

/** The reason and error signature of a run that ended because stages were removed. */
const STAGES_REMOVED = "stages_removed";
const ACTOR = "system:migration";
const MESSAGE = "This run was made of stages, which no longer run. Queue its input again once its factory has a workflow.";

/**
 * End every open run that carries out no workflow, in the caller's transaction, through the state
 * machine: each ends failed with STAGES_REMOVED, its attempt, gates and waits close, and its parent
 * is told. Children go first, so each ends for this reason and not because its parent closed. Returns
 * the ids of the runs it ended.
 */
export const retireStageRuns = (db: ControlPlaneSqlite, at: string): ReadonlyArray<string> => {
  const open = db
    .select()
    .from(factoryRuns)
    .where(inArray(factoryRuns.status, [...OPEN_RUN_STATUSES]))
    .orderBy(desc(factoryRuns.depth), factoryRuns.created_at, factoryRuns.id)
    .all();
  const failure = { errorSignature: STAGES_REMOVED, errorMessage: MESSAGE };
  return open
    .filter((run) => pinnedWorkflow(run.manifest_json) === undefined)
    .flatMap((run) => {
      const ended = transitionRun(db, {
        runId: run.id,
        from: OPEN_RUN_STATUSES,
        to: "failed",
        kind: "retire",
        actor: ACTOR,
        reason: STAGES_REMOVED,
        set: { ...CLEAR_RUN_LEASE, last_error: MESSAGE, not_before: null, required_capabilities: null },
        at,
        event: { stageId: run.current_stage, detail: failure },
        childResult: { failureJson: JSON.stringify({ signature: STAGES_REMOVED, message: MESSAGE }) },
      });
      // Closed with the run above it, by that run's parent-close policy.
      if (!ended.ok) return [];
      if (run.status === "running") {
        closeAttempt(db, {
          runId: run.id,
          factoryId: run.factory_id,
          queueId: run.queue_id,
          stageId: run.current_stage,
          attempt: run.attempts,
          workerId: run.leased_by_worker ?? "unknown",
          outcome: "failed",
          failure,
          actor: ACTOR,
          at,
        });
      }
      closeRunScope(db, run.id, at);
      return [run.id];
    });
};
