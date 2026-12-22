/**
 * Resetting a run to a stage: the operator's resume. The target must be in the run's pinned stage
 * list, or, for a typed workflow, an entry of its journal. The reset re-queues the run there through
 * the state machine (the only way out of a terminal status), forgets the journalled results of the
 * target and later stages, supersedes pending approval gates and records one run_reset event, all in
 * one transaction.
 */
import { sql } from "drizzle-orm";
import { Schema } from "effect";
import type { ControlPlaneSqlite } from "@tx-agent-kit/runtime";
import { isNote } from "@tx-agent-kit/sdk/protocol";
import { cancelRunInTransaction, RunCancellationError } from "./run-cancellation";
import { entriesFrom, forgetEntries, listRunEntries, liveEntries, type RunEntryRow } from "./run-entries";
import { forgetStageResults, supersedePendingApprovals } from "./stale-run-work";
import {
  CLEAR_RUN_LEASE,
  isLegalRunTransition,
  isRunStatus,
  isTerminalRunStatus,
  transitionRun,
  type RunColumnPatch,
  type RunStatus,
} from "./run-state-machine";
import { pinnedWorkflow, runStageIds } from "./run-version-pin";
import { recordSentBack } from "./stage-progress";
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
  /** For a typed workflow: the journal entries the reset forgets, and the step it was sent back to, if any. */
  readonly workflow?: { readonly entries: ReadonlyArray<RunEntryRow>; readonly sentBackTo: string | undefined };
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
 * What a typed workflow does again. Going back to an entry forgets it and every entry that started
 * after it finished. A run that ended without passing also forgets the entries that failed, so
 * resuming it with no target tries those again and keeps everything else.
 */
const planWorkflowReset = (
  db: ControlPlaneSqlite,
  run: { readonly runId: string; readonly status: RunStatus; readonly currentStage: string },
  params: { readonly toStage: string | undefined; readonly invalidateDownstream: boolean },
): { readonly toStage: string; readonly entries: ReadonlyArray<RunEntryRow>; readonly sentBackTo: string | undefined } | undefined => {
  const { toStage } = params;
  // A note belongs to its step, and is no place to go back to.
  if (toStage !== undefined && isNote(toStage)) return undefined;
  const live = liveEntries(db, run.runId);
  const target = live.find((entry) => entry.activity_name === toStage);
  // A step the run was already sent back past, and has not done again yet, may be named once more.
  if (toStage !== undefined && !target && !listRunEntries(db, run.runId).some((entry) => entry.name === toStage)) return undefined;
  const failed = isTerminalRunStatus(run.status) && run.status !== "passed" ? live.filter((entry) => entry.status === "failed") : [];
  const again = new Set([...failed, ...(target ? (params.invalidateDownstream ? entriesFrom(live, target) : [target]) : [])]);
  const sentBackTo = toStage ?? failed[0]?.activity_name;
  return { toStage: sentBackTo ?? run.currentStage, entries: live.filter((entry) => again.has(entry)), sentBackTo };
};

/**
 * Check a reset without writing anything: the run exists, may be reset from its status (any but
 * running), and `toStage` is in its pinned stage list. A run with no stage list at all (created
 * before pinning, of a factory that no longer exists) accepts any stage and forgets only that one.
 * Only a typed workflow may be reset without naming a stage: its journal says where it was.
 */
export const planRunReset = (
  db: ControlPlaneSqlite,
  params: { readonly runId: string; readonly toStage?: string | undefined; readonly invalidateDownstream: boolean },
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
  const head = { runId, factoryId: run.factory_id, queueId: run.queue_id, fromStatus, fromStage: run.current_stage };
  if (pinnedWorkflow(run.manifest_json)) {
    const again = planWorkflowReset(
      db,
      { runId, status: fromStatus, currentStage: run.current_stage },
      { toStage, invalidateDownstream: params.invalidateDownstream },
    );
    if (!again) return { ok: false, code: "bad_request", message: `Run "${runId}" has no step called "${toStage}"` };
    const { entries, sentBackTo } = again;
    return {
      ok: true,
      plan: { ...head, toStage: again.toStage, invalidateStages: entries.map((entry) => entry.activity_name), workflow: { entries, sentBackTo } },
    };
  }
  if (toStage === undefined) return { ok: false, code: "bad_request", message: "fromStage is required: name the stage to resume from" };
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
      ...head,
      toStage,
      invalidateStages: !params.invalidateDownstream ? [] : stageIds ? stageIds.slice(startIndex) : [toStage],
    },
  };
};

/**
 * Forget what a plan runs again, in the caller's transaction. A child run that a forgotten entry
 * still waited on is cancelled, because the workflow starts a new one when it gets there. Returns
 * the journal keys freed and the events recorded.
 */
export const forgetPlanned = (
  db: ControlPlaneSqlite,
  plan: RunResetPlan,
  by: { readonly actor: string; readonly at: string },
): { readonly keys: ReadonlyArray<string>; readonly events: ReadonlyArray<FactoryEventEnvelope> } => {
  if (!plan.workflow) return { keys: forgetStageResults(db, plan.runId, plan.invalidateStages, by.at), events: [] };
  const { entries } = plan.workflow;
  const keys = forgetEntries(db, entries, by.at);
  const events = entries.flatMap((entry) => {
    if (entry.child_run_id === null || entry.finished_seq !== null) return [];
    const cancelled = cancelRunInTransaction(db, { runId: entry.child_run_id, ...by, reason: "parent_sent_back" });
    return cancelled instanceof RunCancellationError ? [] : cancelled.events;
  });
  return { keys, events };
};

/**
 * Apply a planned reset: re-queue the run at the target stage (with `set`, for example a new queue
 * or priority), forget the planned stages' journal results, supersede pending gates and record
 * run_reset with the journal keys it forgot. `note` is what the operator asked for: the step a
 * workflow was sent back to is given it. A conflict, writing nothing, when the run's status
 * changed since the plan.
 */
export const applyRunReset = (
  db: ControlPlaneSqlite,
  plan: RunResetPlan,
  params: { readonly mode: string; readonly actor: string; readonly at: string; readonly note?: string | undefined; readonly set?: RunColumnPatch },
):
  | { readonly ok: true; readonly event: FactoryEventEnvelope; readonly relatedEvents: ReadonlyArray<FactoryEventEnvelope> }
  | RunResetRefusal => {
  const { runId, toStage } = plan;
  const cancelledChildren: Array<FactoryEventEnvelope> = [];
  const result = transitionRun(db, {
    runId,
    from: [plan.fromStatus],
    to: "queued",
    kind: "reset",
    actor: params.actor,
    set: { ...CLEAR_RUN_LEASE, last_error: null, not_before: null, required_capabilities: null, ...params.set, current_stage: toStage },
    at: params.at,
    sideWrites: () => {
      const { keys, events } = forgetPlanned(db, plan, { actor: params.actor, at: params.at });
      cancelledChildren.push(...events);
      supersedePendingApprovals(db, runId, params.at);
      const step = plan.workflow?.sentBackTo;
      if (step !== undefined && params.note !== undefined) {
        recordSentBack(db, { runId, factoryId: plan.factoryId, gateId: step, toStage: step, note: params.note, by: params.actor, at: params.at });
      }
      return { invalidatedJournalKeys: JSON.stringify(keys) };
    },
    event: {
      stageId: toStage,
      detail: { fromStage: plan.fromStage, toStage, mode: params.mode, actor: params.actor },
    },
  });
  return result.ok
    ? { ok: true, event: result.event, relatedEvents: [...cancelledChildren, ...result.relatedEvents] }
    : {
        ok: false,
        code: "conflict",
        message: `Run "${runId}" changed status to "${result.currentStatus ?? "deleted"}" before it could be reset`,
      };
};
