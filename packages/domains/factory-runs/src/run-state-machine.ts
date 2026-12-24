/**
 * The run lifecycle as one declared state machine. Every change to factory_runs.status goes through
 * `transitionRun`: an UPDATE conditional on the status it read, allowed only along the transition
 * table, that appends the transition's event to factory_events in the same transaction. Terminal
 * statuses are final; only a `reset` (an operator's resume) leaves them, and only to queued. A run
 * that reaches one stops waiting: its waiting signals time out in the same transaction.
 *
 * A transition to a terminal status also closes the run's place in its hierarchy, in the same
 * transaction, whichever path ended it: the parent's child_workflow activity settles
 * (INV-DUR-025) and each open child follows its parent-close policy (INV-DUR-026). A typed workflow
 * that waits on the run is given its outcome and wakes, and what the run's own workflow left
 * unfinished is forgotten. How the run ended is kept for good (INV-DUR-074).
 *
 * Announcing the returned events on a live bus is the caller's job, after its transaction commits.
 */
import { and, eq, inArray, isNotNull, sql, type SQL } from "drizzle-orm";
import { Schema } from "effect";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { PARENT_CLOSE_POLICIES, type ParentClosePolicy } from "@factorify/sdk/protocol";
import type { WorkflowSignal } from "./durable-workflow";
import { appendFactoryEvent } from "./factory-event-log";
import { recordClosing } from "./run-closings";
import { makeFactoryEventEnvelope } from "./instrumentation";
import type { FactoryEventEnvelope, FactoryEventPayloadValue, FactoryEventType } from "./instrumentation-schema";
import {
  childOutcome,
  closeRunScope,
  MAX_WORKFLOW_DEPTH,
  recordCancelRequest,
  recordUnusedSignals,
  settleChildActivity,
  supersedePendingApprovals,
  timeOutWaitingSignals,
  type ChildRunResult,
  type RunControlRequest,
} from "./run-scope";
import { forgetUnfinishedEntries, type RunEntryRow, settleChildEntry } from "./run-entries";
import { isRunStatus, isTerminalRunStatus, OPEN_RUN_STATUSES, type RunStatus } from "./run-status";
import { factoryRuns } from "./schema";

/** A run asked to cancel while no worker holds it ends cancelled at once. */
const CANCEL_AT_ONCE: ReadonlyArray<RunStatus> = OPEN_RUN_STATUSES.filter((status) => status !== "running");

const isParentClosePolicy = Schema.is(Schema.Literals(PARENT_CLOSE_POLICIES));

/** The reason a run closes because the run above it did. */
const PARENT_CLOSED = "parent_closed";

/**
 * The legal transitions other than a reset or a retirement. A terminal status has none: nothing but a reset moves
 * a finished run.
 */
const RUN_TRANSITIONS: { readonly [From in RunStatus]: ReadonlyArray<RunStatus> } = {
  queued: ["running", "cancelled", "terminated", "timed_out"],
  running: ["queued", "passed", "failed", "waiting-human-review", "sleeping", "cancelled", "terminated", "timed_out"],
  sleeping: ["queued", "cancelled", "terminated", "timed_out"],
  paused: ["queued", "cancelled", "terminated", "timed_out"],
  "waiting-human-review": ["rejected", "queued", "cancelled", "terminated", "timed_out"],
  passed: [],
  failed: [],
  rejected: [],
  cancelled: [],
  terminated: [],
  timed_out: [],
};

/**
 * Why a run moves. `reset` is the operator's resume: it re-queues a run from any status but
 * running, terminal ones included, and is the only way out of a terminal status. `retire` ends an
 * open run that nothing can carry out any more, whatever it was doing.
 */
type RunTransitionKind =
  | "claim"
  | "complete"
  | "release"
  | "reclaim"
  | "dead_letter"
  | "hold"
  | "sleep"
  | "wake"
  | "approval"
  | "cancel"
  | "terminate"
  | "timeout"
  | "retire"
  | "reset";

/** Whether the table allows `from` to `to` for this kind of transition. */
export const isLegalRunTransition = (from: RunStatus, to: RunStatus, kind: RunTransitionKind): boolean =>
  kind === "reset"
    ? to === "queued" && from !== "running"
    : kind === "retire"
      ? to === "failed" && !isTerminalRunStatus(from)
      : RUN_TRANSITIONS[from].includes(to);

/** factory_runs columns a transition may set beside status and updated_at. */
type RunColumns = Pick<
  typeof factoryRuns.$inferSelect,
  | "current_stage"
  | "queue_id"
  | "priority"
  | "leased_by_worker"
  | "lease_expires_at"
  | "attempts"
  | "last_error"
  | "human_verdict"
  | "rubric_score"
  | "blocker_count"
  | "final_artifact_uri"
  | "final_artifact_sha256"
  | "cost_millicents"
  | "published_at"
  | "not_before"
  | "required_capabilities"
  | "arm_reward"
>;

/** Column values a transition writes: a value, or an expression such as sql`attempts + 1`. */
export type RunColumnPatch = { readonly [Column in keyof RunColumns]?: RunColumns[Column] | SQL };

/** The patch that takes a run off its worker. */
export const CLEAR_RUN_LEASE = { leased_by_worker: null, lease_expires_at: null } as const satisfies RunColumnPatch;

interface RunTransition {
  readonly runId: string;
  /** The statuses the caller expects the run to be in; the table filters out illegal ones. */
  readonly from: ReadonlyArray<RunStatus>;
  readonly to: RunStatus;
  readonly kind: RunTransitionKind;
  readonly actor: string;
  readonly reason?: string | undefined;
  readonly set?: RunColumnPatch | undefined;
  /** A further condition the row must meet, such as a lease and attempt fence. */
  readonly where?: SQL | undefined;
  readonly at: string;
  /**
   * Writes that commit or roll back with the transition, run once its UPDATE has matched (the
   * journal keys a reset forgets, the activities a cancel closes). What it returns joins the
   * event payload.
   */
  readonly sideWrites?: ((fromStatus: RunStatus) => Readonly<Record<string, FactoryEventPayloadValue>>) | undefined;
  /** What the event records beside the transition itself. */
  readonly event?:
    | {
        readonly stageId?: string | undefined;
        readonly workerId?: string | undefined;
        readonly detail?: Readonly<Record<string, FactoryEventPayloadValue>> | undefined;
      }
    | undefined;
  /** What the run produced, for its parent's activity when this transition ends a child run. */
  readonly childResult?: ChildRunResult | undefined;
  /** The signals that the run's workflow had stopped waiting for when it ended by itself. */
  readonly signalsGivenUp?: ReadonlyArray<string> | undefined;
}

export type RunTransitionResult =
  | {
      readonly ok: true;
      readonly fromStatus: RunStatus;
      readonly event: FactoryEventEnvelope;
      /**
       * The other events a terminal transition recorded, in append order, all before `event`: the
       * signals the run never used, its parent's child settlement and its children's parent-close.
       */
      readonly relatedEvents: ReadonlyArray<FactoryEventEnvelope>;
    }
  /** The run is missing (currentStatus null), in another status, or failed the `where` fence. */
  | { readonly ok: false; readonly currentStatus: string | null };

/**
 * Every event a transition recorded, in append order with the run's own last, for the caller to
 * announce once its transaction commits. A refused transition recorded none.
 */
export const transitionEvents = (result: RunTransitionResult): ReadonlyArray<FactoryEventEnvelope> =>
  result.ok ? [...result.relatedEvents, result.event] : [];

const eventTypeOf = (to: RunStatus, kind: RunTransitionKind): FactoryEventType => {
  if (kind === "reset") return "run_reset";
  if (kind === "dead_letter") return "run_dead_lettered";
  if (kind === "claim") return "run_claimed";
  switch (to) {
    case "passed":
      return "run_passed";
    case "failed":
      return "run_failed";
    case "rejected":
      return "run_rejected";
    case "cancelled":
      return "run_cancelled";
    case "terminated":
      return "run_terminated";
    case "timed_out":
      return "run_timed_out";
    default:
      return "run_transitioned";
  }
};

/** Run `body` in a savepoint: it joins the caller's transaction, or is its own when there is none. */
const inSavepoint = <A>(db: ControlPlaneSqlite, body: () => A): A => {
  db.run(sql`SAVEPOINT run_transition`);
  let committed = false;
  try {
    const result = body();
    db.run(sql`RELEASE run_transition`);
    committed = true;
    return result;
  } finally {
    if (!committed) {
      db.run(sql`ROLLBACK TO run_transition`);
      db.run(sql`RELEASE run_transition`);
    }
  }
};

/**
 * Whether a terminal transition applies the run's children's parent-close policies itself, or a
 * parent-close already under way (which walks the tree level by level) does it for them.
 */
type ChildClosing = "close_children" | "within_parent_close";

const openChildrenOf = (db: ControlPlaneSqlite, parentIds: ReadonlyArray<string>) =>
  db
    .select({ id: factoryRuns.id, parent_close_policy: factoryRuns.parent_close_policy })
    .from(factoryRuns)
    .where(and(inArray(factoryRuns.parent_run_id, [...parentIds]), inArray(factoryRuns.status, [...OPEN_RUN_STATUSES])))
    .orderBy(factoryRuns.created_at, factoryRuns.id)
    .all();

/**
 * A child's policy. A child spawned before policies were stored has none: it is cancelled, as every
 * child was before (spawns since store the configured default).
 */
const policyOf = (stored: string | null): ParentClosePolicy => (isParentClosePolicy(stored) ? stored : "request_cancel");

/** What a cancel did. Its events are in append order: the run's descendants' first, its own last. */
export type RunCancelOutcome =
  | { readonly status: "cancelled"; readonly fromStatus: RunStatus; readonly events: ReadonlyArray<FactoryEventEnvelope> }
  | {
      readonly status: "cancel_requested";
      readonly fromStatus: "running";
      readonly signal: WorkflowSignal;
      /** True when the run already held a cancel request: it is returned and nothing is written. */
      readonly duplicate: boolean;
      readonly events: ReadonlyArray<FactoryEventEnvelope>;
    };

type RunCancelRefusal = { readonly status: "refused"; readonly currentStatus: string | null };

const cancelWithin = (db: ControlPlaneSqlite, request: RunControlRequest, closing: ChildClosing): RunCancelOutcome | RunCancelRefusal => {
  const result = applyTransition(
    db,
    {
      runId: request.runId,
      from: CANCEL_AT_ONCE,
      to: "cancelled",
      kind: "cancel",
      actor: request.actor,
      reason: request.reason,
      set: CLEAR_RUN_LEASE,
      at: request.at,
      sideWrites: () => closeRunScope(db, request.runId, request.at),
    },
    closing,
  );
  if (result.ok) return { status: "cancelled", fromStatus: result.fromStatus, events: transitionEvents(result) };
  if (result.currentStatus !== "running") return { status: "refused", currentStatus: result.currentStatus };
  const { signal, duplicate, event } = recordCancelRequest(db, request);
  return { status: "cancel_requested", fromStatus: "running", signal, duplicate, events: event ? [event] : [] };
};

/**
 * Cancel one run (INV-DUR-007): at once when no worker holds it, by a durable request when one
 * does.
 */
export const cancelRun = (db: ControlPlaneSqlite, request: RunControlRequest): RunCancelOutcome | RunCancelRefusal =>
  cancelWithin(db, request, "close_children");

/**
 * Apply each open child's parent-close policy once `parent` has reached a terminal status
 * (INV-DUR-026), in its transaction, level by level, at most MAX_WORKFLOW_DEPTH levels down.
 * A terminated or cancelled child closes its own scope and its children follow their own
 * policies; a running child asked to cancel ends cancelled when its attempt completes, so its
 * children follow their policies now. An abandoned child and everything below it carry on. A run
 * reached twice (a corrupted parent link that loops) is visited once. Appends the children's
 * events to `events`; returns the counts the parent's event records, or nothing when it had no
 * open child.
 */
const closeChildren = (
  db: ControlPlaneSqlite,
  parent: { readonly runId: string; readonly actor: string; readonly at: string },
  events: Array<FactoryEventEnvelope>,
): Readonly<Record<string, number>> => {
  const counts = { terminatedRuns: 0, cancelledRuns: 0, cancelRequestedRuns: 0, abandonedRuns: 0 };
  let reached = 0;
  const visited = new Set([parent.runId]);
  let frontier: ReadonlyArray<string> = [parent.runId];
  for (let level = 0; level < MAX_WORKFLOW_DEPTH && frontier.length > 0; level += 1) {
    const closing: Array<string> = [];
    for (const child of openChildrenOf(db, frontier)) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      reached += 1;
      switch (policyOf(child.parent_close_policy)) {
        case "abandon":
          counts.abandonedRuns += 1;
          continue;
        case "terminate": {
          const result = applyTransition(
            db,
            {
              runId: child.id,
              from: OPEN_RUN_STATUSES,
              to: "terminated",
              kind: "terminate",
              actor: parent.actor,
              reason: PARENT_CLOSED,
              set: CLEAR_RUN_LEASE,
              at: parent.at,
              sideWrites: () => closeRunScope(db, child.id, parent.at, "terminated"),
            },
            "within_parent_close",
          );
          if (!result.ok) continue;
          events.push(...result.relatedEvents, result.event);
          counts.terminatedRuns += 1;
          break;
        }
        case "request_cancel": {
          const step = cancelWithin(db, { runId: child.id, actor: parent.actor, reason: PARENT_CLOSED, at: parent.at }, "within_parent_close");
          if (step.status === "refused") continue;
          events.push(...step.events);
          if (step.status === "cancelled") counts.cancelledRuns += 1;
          else if (!step.duplicate) counts.cancelRequestedRuns += 1;
          break;
        }
      }
      closing.push(child.id);
    }
    frontier = closing;
  }
  return reached > 0 ? counts : {};
};

const applyTransition = (
  db: ControlPlaneSqlite,
  transition: RunTransition,
  closing: ChildClosing,
): RunTransitionResult =>
  inSavepoint(db, (): RunTransitionResult => {
    const { runId, to, kind, at } = transition;
    const run = db
      .select({ status: factoryRuns.status, factory_id: factoryRuns.factory_id, queue_id: factoryRuns.queue_id, parent_run_id: factoryRuns.parent_run_id })
      .from(factoryRuns)
      .where(eq(factoryRuns.id, runId))
      .get();
    if (!run) return { ok: false, currentStatus: null };
    const fromStatus = run.status;
    if (!isRunStatus(fromStatus) || !transition.from.includes(fromStatus) || !isLegalRunTransition(fromStatus, to, kind)) {
      return { ok: false, currentStatus: fromStatus };
    }

    const [updated] = db
      .update(factoryRuns)
      .set({ ...transition.set, status: to, updated_at: at })
      .where(and(eq(factoryRuns.id, runId), eq(factoryRuns.status, fromStatus), transition.where))
      .returning({ attempts: factoryRuns.attempts })
      .all();
    if (!updated) return { ok: false, currentStatus: fromStatus };
    const sideDetail = transition.sideWrites?.(fromStatus);

    const relatedEvents: Array<FactoryEventEnvelope> = [];
    let childrenDetail: Readonly<Record<string, number>> = {};
    if (isTerminalRunStatus(to)) {
      // A finished run awaits nothing more (INV-DUR-011): the side writes have delivered what they answer.
      timeOutWaitingSignals(db, runId);
      forgetUnfinishedEntries(db, runId, at);
      recordClosing(db, { runId, status: to, at });
      const unused = recordUnusedSignals(
        db,
        { runId, factoryId: run.factory_id, queueId: run.queue_id, actor: transition.actor, at },
        transition.signalsGivenUp,
      );
      if (unused) relatedEvents.push(unused);
      if (run.parent_run_id !== null) {
        const settled = settleChildActivity(db, {
          runId,
          status: to,
          actor: transition.actor,
          reason: transition.reason,
          result: transition.childResult,
          at,
        });
        if (settled) relatedEvents.push(settled);
        const outcome = childOutcome({ runId, status: to, reason: transition.reason, result: transition.childResult });
        const waited = settleChildEntry(db, { parentRunId: run.parent_run_id, runId, outcome, at });
        if (waited) relatedEvents.push(...goOnAfterAnswer(db, waited, { actor: `run:${runId}`, reason: "child_ended", at }));
      }
      if (closing === "close_children") {
        childrenDetail = closeChildren(db, { runId, actor: transition.actor, at }, relatedEvents);
      }
    }

    const { event } = appendFactoryEvent(
      db,
      makeFactoryEventEnvelope({
        eventType: eventTypeOf(to, kind),
        actor: transition.actor,
        runId,
        factoryId: run.factory_id,
        queueId: run.queue_id,
        ...(transition.event?.stageId ? { stageId: transition.event.stageId } : {}),
        ...(transition.event?.workerId ? { workerId: transition.event.workerId } : {}),
        occurredAt: at,
        payload: {
          ...transition.event?.detail,
          ...sideDetail,
          ...childrenDetail,
          fromStatus,
          toStatus: to,
          kind,
          attempt: updated.attempts,
          ...(transition.reason !== undefined ? { reason: transition.reason } : {}),
        },
      }),
    );
    return { ok: true, fromStatus, event, relatedEvents };
  });

/**
 * Move a run along the transition table: one conditional UPDATE and one factory_events row, in one
 * transaction. A run that is missing, in a status outside `from`, in a status the table does not
 * allow to reach `to`, or that fails `where`, is left unchanged and reported with its status.
 *
 * A terminal transition also settles the run's parent activity (INV-DUR-025) and applies its open
 * children's parent-close policies (INV-DUR-026) in the same transaction, after `sideWrites`.
 */
export const transitionRun = (db: ControlPlaneSqlite, transition: RunTransition): RunTransitionResult =>
  applyTransition(db, transition, "close_children");

/**
 * Queue a run that was put down until one of its waits was answered. The review gates it still held
 * are superseded: its workflow asks again, with a new gate, if it still needs them. A run that is not
 * put down is left as it is and reads the answer from its journal. Returns the events recorded.
 */
export const wakeForAnswer = (
  db: ControlPlaneSqlite,
  wake: Pick<RunTransition, "runId" | "actor" | "reason" | "at"> & { readonly from?: RunTransition["from"] },
): ReadonlyArray<FactoryEventEnvelope> =>
  transitionEvents(
    transitionRun(db, {
      from: ["sleeping", "waiting-human-review"],
      ...wake,
      to: "queued",
      kind: "wake",
      set: CLEAR_RUN_LEASE,
      sideWrites: () => {
        supersedePendingApprovals(db, wake.runId, wake.at);
        return {};
      },
    }),
  );

/**
 * Let a run go on now that one of its waits was answered: wake it if it was put down for that wait. A run that is
 * queued for a worker with what its next step needs may go to any other (INV-WF-132): the answer may have decided the
 * race that the step is in, and a worker that finds it has not hands the run on again. `wait` is its entry as it was.
 */
export const goOnAfterAnswer = (
  db: ControlPlaneSqlite,
  wait: Pick<RunEntryRow, "run_id" | "awaited">,
  by: Pick<RunTransition, "actor" | "reason" | "at">,
): ReadonlyArray<FactoryEventEnvelope> => {
  db.update(factoryRuns)
    .set({ required_capabilities: null, updated_at: by.at })
    .where(and(eq(factoryRuns.id, wait.run_id), eq(factoryRuns.status, "queued"), isNotNull(factoryRuns.required_capabilities)))
    .run();
  return wait.awaited === 1 ? wakeForAnswer(db, { runId: wait.run_id, ...by }) : [];
};
