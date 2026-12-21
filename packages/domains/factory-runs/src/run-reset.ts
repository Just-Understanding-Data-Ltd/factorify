/**
 * Resetting a run to a stage: the operator's resume. The target must be in the run's pinned stage
 * list; the reset re-queues the run there through the state machine (the only way out of a
 * terminal status), forgets the journalled results of the target and later stages, supersedes
 * pending approval gates and records one run_reset event, all in one transaction.
 */
import { sql } from "drizzle-orm";
import { Schema } from "effect";
import type { ControlPlaneSqlite } from "@tx-agent-kit/runtime";
import { forgetStageResults, supersedePendingApprovals } from "./stale-run-work";
import {
  CLEAR_RUN_LEASE,
  isLegalRunTransition,
  isRunStatus,
  transitionRun,
  type RunColumnPatch,
  type RunStatus,
} from "./run-state-machine";
import { runStageIds } from "./run-version-pin";
import type { FactoryEventEnvelope } from "./instrumentation-schema";

export interface RunResetPlan {
  readonly runId: string;
  readonly factoryId: string;
  readonly queueId: string;
  readonly fromStatus: RunStatus;
  readonly fromStage: string;
  readonly toStage: string;
  /** The stages whose journalled results the reset forgets: the target and every later stage. */
  readonly invalidateStages: ReadonlyArray<string>;
}

export interface RunResetRefusal {
  readonly ok: false;
  readonly code: "not_found" | "conflict" | "bad_request";
  readonly message: string;
}

const RunRows = Schema.Array(
  Schema.Struct({
    status: Schema.String,
    current_stage: Schema.String,
    queue_id: Schema.String,
    factory_id: Schema.String,
    manifest_json: Schema.String,
  }),
);

/**
 * Check a reset without writing anything: the run exists, may be reset from its status (any but
 * running), and `toStage` is in its pinned stage list. A run with no stage list at all (created
 * before pinning, of a factory that no longer exists) accepts any stage and forgets only that one.
 */
export const planRunReset = (
  db: ControlPlaneSqlite,
  params: { readonly runId: string; readonly toStage: string; readonly invalidateDownstream: boolean },
): { readonly ok: true; readonly plan: RunResetPlan } | RunResetRefusal => {
  const { runId, toStage } = params;
  const [run] = Schema.decodeUnknownSync(RunRows)(
    db.all(sql`SELECT status, current_stage, queue_id, factory_id, manifest_json FROM factory_runs WHERE id = ${runId}`),
  );
  if (!run) return { ok: false, code: "not_found", message: `Run "${runId}" not found` };
  const fromStatus = run.status;
  if (!isRunStatus(fromStatus) || !isLegalRunTransition(fromStatus, "queued", "reset")) {
    return {
      ok: false,
      code: "conflict",
      message:
        fromStatus === "running"
          ? `Run "${runId}" is running on a worker. Cancel it or wait for it to finish before resuming.`
          : `Run "${runId}" cannot be reset from status "${fromStatus}".`,
    };
  }
  const stageIds = runStageIds(db, run);
  const startIndex = stageIds ? stageIds.indexOf(toStage) : -1;
  if (stageIds && startIndex < 0) {
    return {
      ok: false,
      code: "bad_request",
      message: `Stage "${toStage}" is not in run "${runId}"'s stage list (${stageIds.join(", ")})`,
    };
  }
  return {
    ok: true,
    plan: {
      runId,
      factoryId: run.factory_id,
      queueId: run.queue_id,
      fromStatus,
      fromStage: run.current_stage,
      toStage,
      invalidateStages: !params.invalidateDownstream ? [] : stageIds ? stageIds.slice(startIndex) : [toStage],
    },
  };
};

/**
 * Apply a planned reset: re-queue the run at the target stage (with `set`, for example a new queue
 * or priority), forget the planned stages' journal results, supersede pending gates and record
 * run_reset with the journal keys it forgot. A conflict, writing nothing, when the run's status
 * changed since the plan.
 */
export const applyRunReset = (
  db: ControlPlaneSqlite,
  plan: RunResetPlan,
  params: { readonly mode: string; readonly actor: string; readonly at: string; readonly set?: RunColumnPatch },
):
  | { readonly ok: true; readonly event: FactoryEventEnvelope }
  | RunResetRefusal => {
  const { runId, toStage } = plan;
  const result = transitionRun(db, {
    runId,
    from: [plan.fromStatus],
    to: "queued",
    kind: "reset",
    actor: params.actor,
    set: { ...CLEAR_RUN_LEASE, last_error: null, not_before: null, ...params.set, current_stage: toStage },
    at: params.at,
    sideWrites: () => {
      const invalidated = forgetStageResults(db, runId, plan.invalidateStages, params.at);
      supersedePendingApprovals(db, runId, params.at);
      return { invalidatedJournalKeys: JSON.stringify(invalidated) };
    },
    event: {
      stageId: toStage,
      detail: { fromStage: plan.fromStage, toStage, mode: params.mode, actor: params.actor },
    },
  });
  return result.ok
    ? { ok: true, event: result.event }
    : {
        ok: false,
        code: "conflict",
        message: `Run "${runId}" changed status to "${result.currentStatus ?? "deleted"}" before it could be reset`,
      };
};
