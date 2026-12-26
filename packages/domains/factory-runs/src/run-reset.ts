/**
 * Resetting a run: the operator's resume. It carries on where the run failed, or goes back to a named
 * entry of its journal. The reset re-queues the run through the state machine (the only way out of a
 * terminal status), forgets what is to be done again, supersedes pending approval gates and records
 * one run_reset event, all in one transaction.
 */
import { and, eq, gte, isNotNull, lt, or } from "drizzle-orm";
import { ControlPlaneError, type ControlPlaneSqlite } from "@factorify/runtime";
import { isNote, VALUE_UNREADABLE, type Wait } from "@factorify/sdk/protocol";
import { endedAttempts } from "./run-attempts";
import { countedArm } from "./fallback-arms";
import { noteRunAnswers } from "./run-answers";
import { cancelRunInTransaction } from "./run-cancellation";
import { approvedByPerson, asEntryRow, entriesFrom, entryOutcome, failedEntries, forgetEntries, lastForgotten, lastVerdict, listRunEntries, liveEntries, placeToGoBack, type RunEntryRow } from "./run-entries";
import { supersedeExternalRefs } from "./run-external-refs";
import { supersedePendingApprovals } from "./run-scope";
import { CLEAR_RUN_LEASE, isLegalRunTransition, transitionRun, type RunColumnPatch } from "./run-state-machine";
import { isRunStatus, isTerminalRunStatus, type RunStatus } from "./run-status";
import { pinnedWorkflow } from "./run-version-pin";
import { recordDecidedGate, recordRunScore } from "./run-progress";
import type { FactoryEventEnvelope } from "./instrumentation-schema";
import { approvalGates, factoryRuns, workflowJournal } from "./schema";

export interface RunResetPlan {
  readonly runId: string;
  readonly factoryId: string;
  readonly queueId: string;
  readonly armId: string;
  /** What the run had counted for its arm; null when it was no trial of it. */
  readonly armReward: number | null;
  readonly fromStatus: RunStatus;
  readonly fromStage: string;
  readonly toStage: string;
  /** The journal entries the reset forgets. */
  readonly entries: ReadonlyArray<RunEntryRow>;
  /** The step that the run does again, or goes on with, if any. A note is for that one. */
  readonly sentBackTo: string | undefined;
}

interface RunResetRefusal {
  readonly ok: false;
  readonly code: "not_found" | "conflict" | "bad_request";
  readonly message: string;
}

/** The signal that a run failed with because its value could not be read, if that is how its last attempt ended. */
export const unreadSignal = (db: ControlPlaneSqlite, runId: string, live: ReadonlyArray<RunEntryRow>): RunEntryRow | undefined => {
  const failure = endedAttempts(db, runId).at(-1)?.failure;
  return failure?.errorSignature === VALUE_UNREADABLE
    ? live.find(({ kind, activity_name }) => kind === "signal" && activity_name === failure.errorStep)
    : undefined;
};

/**
 * What a run does again. Going back to an entry forgets it and every entry that started
 * after it finished. A run that ended without passing also forgets the entries that failed, and a signal that
 * failed it because it could not be read, so resuming it with no target tries those again and keeps everything else.
 */
const planAgain = (
  db: ControlPlaneSqlite,
  run: { readonly runId: string; readonly status: RunStatus; readonly currentStage: string },
  params: { readonly toStage: string | undefined; readonly invalidateDownstream: boolean },
): { readonly toStage: string; readonly entries: ReadonlyArray<RunEntryRow>; readonly sentBackTo: string | undefined } | undefined => {
  const { toStage } = params;
  // A note belongs to its step, and is no place to go back to.
  if (toStage !== undefined && isNote(toStage)) return undefined;
  const live = liveEntries(db, run.runId);
  const place = (name: string | undefined) => name && placeToGoBack(live, name);
  const target = live.find((entry) => entry.activity_name === place(toStage));
  const wasStarted = (name: string): boolean => listRunEntries(db, run.runId).some((entry) => entry.name === name);
  // A step the run was already sent back past, and has not done again yet, may be named once more.
  if (toStage !== undefined && !target && !wasStarted(toStage)) return undefined;
  const unread = run.status === "failed" ? unreadSignal(db, run.runId, live) : undefined;
  const failed = isTerminalRunStatus(run.status) && run.status !== "passed" ? [...failedEntries(live), ...(unread ? [unread] : [])] : [];
  const again = new Set([...failed, ...(target ? (params.invalidateDownstream ? entriesFrom(live, target) : [target]) : [])]);
  const isUnderWay = !live.some((entry) => entry.activity_name === run.currentStage && entry.finished_seq !== null) && wasStarted(run.currentStage);
  // The run may have got over the failures before the last one. With none it was stopped, maybe in the middle of a step.
  const sentBackTo = place(toStage ?? failed.at(-1)?.activity_name ?? (isUnderWay ? run.currentStage : undefined));
  return { toStage: sentBackTo ?? run.currentStage, entries: live.filter((entry) => again.has(entry)), sentBackTo };
};

/**
 * Check a reset without writing anything: the run exists, still has its history (INV-DUR-050), may be reset from its
 * status (any but running), carries out a workflow, and has `toStage` in its journal. A reset that names no step tries
 * again what failed.
 */
export const planRunReset = (
  db: ControlPlaneSqlite,
  params: { readonly runId: string; readonly toStage?: string | undefined; readonly invalidateDownstream: boolean },
): { readonly ok: true; readonly plan: RunResetPlan } | RunResetRefusal => {
  const { runId, toStage } = params;
  const run = db
    .select({
      status: factoryRuns.status,
      current_stage: factoryRuns.current_stage,
      queue_id: factoryRuns.queue_id,
      factory_id: factoryRuns.factory_id,
      arm_id: factoryRuns.arm_id,
      counted_arm_id: factoryRuns.counted_arm_id,
      arm_reward: factoryRuns.arm_reward,
      manifest_json: factoryRuns.manifest_json,
      history_pruned_at: factoryRuns.history_pruned_at,
    })
    .from(factoryRuns)
    .where(eq(factoryRuns.id, runId))
    .get();
  if (!run) return { ok: false, code: "not_found", message: `Run "${runId}" not found` };
  if (run.history_pruned_at !== null) {
    return { ok: false, code: "conflict", message: `The history of run "${runId}" was deleted, so it cannot go on from where it was. Queue its input again as a new run` };
  }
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
  if (!pinnedWorkflow(run.manifest_json)) {
    return { ok: false, code: "bad_request", message: `Run "${runId}" was made of stages, which no longer run. Queue its input again instead` };
  }
  const again = planAgain(
    db,
    { runId, status: fromStatus, currentStage: run.current_stage },
    { toStage, invalidateDownstream: params.invalidateDownstream },
  );
  return again
    ? {
        ok: true,
        plan: {
          runId,
          factoryId: run.factory_id,
          queueId: run.queue_id,
          armId: countedArm(run),
          armReward: run.arm_reward,
          fromStatus,
          fromStage: run.current_stage,
          ...again,
        },
      }
    : { ok: false, code: "bad_request", message: `Run "${runId}" has no step called "${toStage}"` };
};

/**
 * Forget what a plan runs again, in the caller's transaction. A child run that a forgotten entry
 * still waited on is cancelled, because the workflow starts a new one when it gets there. The run's
 * score becomes that of the last verdict that stands. Returns the other events recorded, and what the event
 * of it says: `replacedWork` is true when finished work is done again and not only what failed, unless all
 * that the run had published stands.
 */
export const forgetPlanned = (
  db: ControlPlaneSqlite,
  plan: RunResetPlan,
  by: { readonly actor: string; readonly at: string },
): {
  readonly detail: { readonly invalidatedJournalKeys: string; readonly replacedWork: boolean };
  readonly events: ReadonlyArray<FactoryEventEnvelope>;
} => {
  const { entries } = plan;
  const keys = forgetEntries(db, entries, by.at);
  if (entries.length > 0) {
    noteRunAnswers(db, plan.runId, by.at);
    const stands = lastVerdict(liveEntries(db, plan.runId));
    recordRunScore(db, { runId: plan.runId, score: stands?.score ?? null, blockers: stands?.blockers ?? 0, at: by.at });
  }
  const events = entries.flatMap((entry) => {
    if (entry.child_run_id === null || entry.finished_seq !== null) return [];
    const cancelled = cancelRunInTransaction(db, { runId: entry.child_run_id, ...by, reason: "parent_sent_back" });
    return cancelled instanceof ControlPlaneError ? [] : cancelled.events;
  });
  // A signal is no work, and a run that failed made nothing of it.
  const replacedWork = entries.some(({ kind, status }) => status === "completed" && !(kind === "signal" && plan.fromStatus === "failed"));
  const stillPublished = supersedeExternalRefs(db, { runId: plan.runId, stepNames: entries.map(({ activity_name }) => activity_name), replacedWork, at: by.at });
  return { detail: { invalidatedJournalKeys: JSON.stringify(keys), replacedWork: replacedWork && !stillPublished }, events };
};

/**
 * Apply a planned reset: re-queue the run at the target step (with `set`, for example a new queue
 * or priority), forget the planned entries and what people said of the result, supersede pending gates and record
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
  // What was said of the result is about what the run was until now. What a review approved, it still is.
  const kept = liveEntries(db, runId).filter(({ activity_name }) => !plan.entries.some((entry) => entry.activity_name === activity_name));
  const result = transitionRun(db, {
    runId,
    from: [plan.fromStatus],
    to: "queued",
    kind: "reset",
    actor: params.actor,
    set: {
      ...CLEAR_RUN_LEASE,
      last_error: null,
      not_before: null,
      required_capabilities: null,
      arm_reward: null,
      human_verdict: approvedByPerson(kept) ? "good" : null,
      ...params.set,
      current_stage: toStage,
    },
    at: params.at,
    sideWrites: () => {
      const { detail, events } = forgetPlanned(db, plan, { actor: params.actor, at: params.at });
      cancelledChildren.push(...events);
      supersedePendingApprovals(db, runId, params.at);
      const step = plan.sentBackTo;
      if (step !== undefined && params.note !== undefined) {
        recordDecidedGate(db, {
          runId,
          factoryId: plan.factoryId,
          gateId: step,
          decision: "rewind",
          toStage: step,
          note: params.note,
          by: params.actor,
          at: params.at,
        });
      }
      return detail;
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

/**
 * The child run that a parent goes on with when it asks for a child again after a resume: the one it asked for last
 * with the same wait, when that did not pass, or was stopped with the parent. None when the run was sent back to that
 * wait while it was open, or to something that had finished before it started, because that work is to be done anew.
 */
export const childLeftOff = (db: ControlPlaneSqlite, runId: string, wait: Wait): string | undefined => {
  const last = asEntryRow(lastForgotten(db, runId, wait.name));
  if (!last || last.child_run_id === null || last.wait_json !== JSON.stringify(wait) || entryOutcome(last)?.ok) return undefined;
  const doneAnew = db
    .select({ id: approvalGates.id })
    .from(approvalGates)
    .leftJoin(
      workflowJournal,
      and(
        eq(workflowJournal.run_id, approvalGates.run_id),
        eq(workflowJournal.activity_name, approvalGates.rewind_to_stage),
        eq(workflowJournal.status, "invalidated"),
        eq(workflowJournal.updated_at, approvalGates.resolved_at),
        lt(workflowJournal.finished_seq, last.started_seq),
      ),
    )
    .where(
      and(
        eq(approvalGates.run_id, runId),
        eq(approvalGates.decision, "rewind"),
        gte(approvalGates.resolved_at, last.updated_at),
        or(isNotNull(workflowJournal.id), last.finished_seq === null ? eq(approvalGates.resolved_at, last.updated_at) : undefined),
      ),
    )
    .get();
  return doneAnew ? undefined : last.child_run_id;
};
