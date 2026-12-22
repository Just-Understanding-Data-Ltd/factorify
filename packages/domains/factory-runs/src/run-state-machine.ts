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
 * unfinished is forgotten.
 *
 * Announcing the returned events on a live bus is the caller's job, after its transaction commits.
 */
import { sql, type SQL } from "drizzle-orm";
import { Schema } from "effect";
import type { ControlPlaneSqlite } from "@tx-agent-kit/runtime";
import type { WorkflowSignal } from "./durable-workflow";
import { appendFactoryEvent } from "./factory-event-log";
import { makeFactoryEventEnvelope } from "./instrumentation";
import type { FactoryEventEnvelope, FactoryEventPayloadValue, FactoryEventType } from "./instrumentation-schema";
import {
  childOutcome,
  closeRunScope,
  MAX_WORKFLOW_DEPTH,
  recordCancelRequest,
  settleChildActivity,
  timeOutWaitingSignals,
  type ChildRunResult,
  type RunControlRequest,
} from "./run-scope";
import { forgetUnfinishedEntries, settleChildEntry } from "./run-entries";
import { supersedePendingApprovals } from "./stale-run-work";

export const RUN_STATUSES = [
  "queued",
  "running",
  "sleeping",
  "paused",
  "waiting-human-review",
  "passed",
  "failed",
  "rejected",
  "cancelled",
  "terminated",
  "timed_out",
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export const TERMINAL_RUN_STATUSES = [
  "passed",
  "failed",
  "rejected",
  "cancelled",
  "terminated",
  "timed_out",
] as const satisfies ReadonlyArray<RunStatus>;
export type TerminalRunStatus = (typeof TERMINAL_RUN_STATUSES)[number];

export const isTerminalRunStatus = Schema.is(Schema.Literals(TERMINAL_RUN_STATUSES));

/** Every status that is not terminal: a run in one of these is still open. */
export const OPEN_RUN_STATUSES: ReadonlyArray<RunStatus> = RUN_STATUSES.filter((status) => !isTerminalRunStatus(status));

/** A run in one of these ended with nothing to show, so its input may be run again. */
export const UNSUCCESSFUL_RUN_STATUSES = ["failed", "cancelled", "terminated", "timed_out"] as const satisfies ReadonlyArray<TerminalRunStatus>;

/** A run asked to cancel while no worker holds it ends cancelled at once. */
const CANCEL_AT_ONCE: ReadonlyArray<RunStatus> = OPEN_RUN_STATUSES.filter((status) => status !== "running");

/**
 * What a child run does when its parent reaches a terminal status (INV-DUR-026): `terminate` ends
 * it terminated, `request_cancel` cancels it as an operator's cancel would (INV-DUR-007), and
 * `abandon` leaves it, and everything below it, running.
 */
const PARENT_CLOSE_POLICIES = ["terminate", "request_cancel", "abandon"] as const;
export type ParentClosePolicy = (typeof PARENT_CLOSE_POLICIES)[number];

const isParentClosePolicy = Schema.is(Schema.Literals(PARENT_CLOSE_POLICIES));

/** The reason a run closes because the run above it did. */
const PARENT_CLOSED = "parent_closed";

/**
 * The legal transitions other than a reset or a retirement. A terminal status has none: nothing but a reset moves
 * a finished run.
 */
export const RUN_TRANSITIONS: { readonly [From in RunStatus]: ReadonlyArray<RunStatus> } = {
  queued: ["running", "cancelled", "terminated", "timed_out"],
  running: ["queued", "passed", "failed", "waiting-human-review", "sleeping", "cancelled", "terminated", "timed_out"],
  sleeping: ["queued", "cancelled", "terminated", "timed_out"],
  paused: ["queued", "cancelled", "terminated", "timed_out"],
  "waiting-human-review": ["passed", "rejected", "queued", "cancelled", "terminated", "timed_out"],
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
export type RunTransitionKind =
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

export const isRunStatus = Schema.is(Schema.Literals(RUN_STATUSES));

/** Whether the table allows `from` to `to` for this kind of transition. */
export const isLegalRunTransition = (from: RunStatus, to: RunStatus, kind: RunTransitionKind): boolean =>
  kind === "reset"
    ? to === "queued" && from !== "running"
    : kind === "retire"
      ? to === "failed" && !isTerminalRunStatus(from)
      : RUN_TRANSITIONS[from].includes(to);

/** factory_runs columns a transition may set beside status and updated_at. */
interface RunColumns {
  readonly current_stage: string;
  readonly queue_id: string;
  readonly priority: string;
  readonly leased_by_worker: string | null;
  readonly lease_expires_at: string | null;
  readonly attempts: number;
  readonly last_error: string | null;
  readonly human_verdict: string | null;
  readonly rubric_score: number | null;
  readonly blocker_count: number | null;
  readonly final_artifact_uri: string | null;
  readonly final_artifact_sha256: string | null;
  readonly cost_millicents: number;
  readonly published_at: string | null;
  /** A queued run is claimable only at or after this instant (ISO-8601 UTC); null means now. */
  readonly not_before: string | null;
  /** JSON list of capabilities the next step of a typed workflow needs; null when it asks for none. */
  readonly required_capabilities: string | null;
  /** What the run counts for its arm, from 0 to 1; null while it is no trial of it. */
  readonly arm_reward: number | null;
}

/** Column values a transition writes: a value, or an expression such as sql`attempts + 1`. */
export type RunColumnPatch = { readonly [Column in keyof RunColumns]?: RunColumns[Column] | SQL };

/** The patch that takes a run off its worker. */
export const CLEAR_RUN_LEASE = { leased_by_worker: null, lease_expires_at: null } as const satisfies RunColumnPatch;

export interface RunTransition {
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
}

export type RunTransitionResult =
  | {
      readonly ok: true;
      readonly fromStatus: RunStatus;
      readonly event: FactoryEventEnvelope;
      /**
       * The events a terminal transition recorded for other runs, in append order, all before
       * `event`: its parent's child settlement and its children's parent-close.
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

const RunHead = Schema.Struct({
  status: Schema.String,
  factory_id: Schema.String,
  queue_id: Schema.String,
  parent_run_id: Schema.NullOr(Schema.String),
});
const RunHeadRows = Schema.Array(RunHead);
const AttemptRows = Schema.Array(Schema.Struct({ attempts: Schema.Number }));
const OpenChildRows = Schema.Array(Schema.Struct({ id: Schema.String, parent_close_policy: Schema.NullOr(Schema.String) }));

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

/** The patch as further SET assignments, each led by a comma; empty for no patch. */
const patchAssignments = (patch: RunColumnPatch): SQL => {
  const assignments = Object.entries(patch).flatMap(([column, value]) =>
    value === undefined ? [] : [sql`${sql.identifier(column)} = ${value}`],
  );
  return assignments.length > 0 ? sql`, ${sql.join(assignments, sql`, `)}` : sql``;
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

/** One open child of a closing run, with the policy it was spawned with. */
type OpenChild = (typeof OpenChildRows)["Type"][number];

const openChildrenOf = (db: ControlPlaneSqlite, parentIds: ReadonlyArray<string>): ReadonlyArray<OpenChild> =>
  Schema.decodeUnknownSync(OpenChildRows)(
    db.all(sql`SELECT id, parent_close_policy FROM factory_runs
      WHERE parent_run_id IN (${sql.join(
        parentIds.map((id) => sql`${id}`),
        sql`, `,
      )}) AND status IN (${sql.join(
        OPEN_RUN_STATUSES.map((status) => sql`${status}`),
        sql`, `,
      )})
      ORDER BY created_at, id`),
  );

/**
 * A child's policy. A child spawned before policies were stored has none: it is cancelled, as every
 * child was before (spawns since store the configured default).
 */
const policyOf = (child: OpenChild): ParentClosePolicy =>
  child.parent_close_policy !== null && isParentClosePolicy(child.parent_close_policy)
    ? child.parent_close_policy
    : "request_cancel";

export type RunCancelStep =
  | { readonly kind: "cancelled"; readonly fromStatus: RunStatus; readonly events: ReadonlyArray<FactoryEventEnvelope> }
  | {
      readonly kind: "requested";
      readonly signal: WorkflowSignal;
      /** True when the run already held a cancel request: it is returned and nothing is written. */
      readonly duplicate: boolean;
      readonly events: ReadonlyArray<FactoryEventEnvelope>;
    }
  | { readonly kind: "refused"; readonly currentStatus: string | null };

const cancelWithin = (
  db: ControlPlaneSqlite,
  request: RunControlRequest,
  close: () => Readonly<Record<string, FactoryEventPayloadValue>>,
  closing: ChildClosing,
): RunCancelStep => {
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
      sideWrites: close,
    },
    closing,
  );
  if (result.ok) return { kind: "cancelled", fromStatus: result.fromStatus, events: transitionEvents(result) };
  if (result.currentStatus !== "running") return { kind: "refused", currentStatus: result.currentStatus };
  const { signal, duplicate, event } = recordCancelRequest(db, request);
  return { kind: "requested", signal, duplicate, events: event ? [event] : [] };
};

/**
 * Cancel one run (INV-DUR-007): at once when no worker holds it, by a durable request when one
 * does. `close` runs in the transition's transaction and returns the detail its event records.
 * The events are in append order, the run's own last.
 */
export const cancelRun = (
  db: ControlPlaneSqlite,
  request: RunControlRequest,
  close: () => Readonly<Record<string, FactoryEventPayloadValue>>,
): RunCancelStep => cancelWithin(db, request, close, "close_children");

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
      const closeOwnScope = () => closeRunScope(db, child.id, parent.at);
      switch (policyOf(child)) {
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
              sideWrites: closeOwnScope,
            },
            "within_parent_close",
          );
          if (!result.ok) continue;
          events.push(...result.relatedEvents, result.event);
          counts.terminatedRuns += 1;
          break;
        }
        case "request_cancel": {
          const step = cancelWithin(
            db,
            { runId: child.id, actor: parent.actor, reason: PARENT_CLOSED, at: parent.at },
            closeOwnScope,
            "within_parent_close",
          );
          if (step.kind === "refused") continue;
          events.push(...step.events);
          if (step.kind === "cancelled") counts.cancelledRuns += 1;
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
    const [run] = Schema.decodeUnknownSync(RunHeadRows)(
      db.all(sql`SELECT status, factory_id, queue_id, parent_run_id FROM factory_runs WHERE id = ${runId}`),
    );
    if (!run) return { ok: false, currentStatus: null };
    const fromStatus = run.status;
    if (!isRunStatus(fromStatus) || !transition.from.includes(fromStatus) || !isLegalRunTransition(fromStatus, to, kind)) {
      return { ok: false, currentStatus: fromStatus };
    }

    const [updated] = Schema.decodeUnknownSync(AttemptRows)(
      db.all(sql`UPDATE factory_runs SET status = ${to}, updated_at = ${at}${patchAssignments(transition.set ?? {})}
        WHERE id = ${runId} AND status = ${fromStatus}${transition.where ? sql` AND (${transition.where})` : sql``}
        RETURNING attempts`),
    );
    if (!updated) return { ok: false, currentStatus: fromStatus };
    const sideDetail = transition.sideWrites?.(fromStatus);

    const relatedEvents: Array<FactoryEventEnvelope> = [];
    let childrenDetail: Readonly<Record<string, number>> = {};
    if (isTerminalRunStatus(to)) {
      // A finished run awaits nothing more (INV-DUR-011): the side writes have delivered what they answer.
      timeOutWaitingSignals(db, runId);
      forgetUnfinishedEntries(db, runId, at);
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
        if (waited?.awaited === 1) {
          relatedEvents.push(...wakeForAnswer(db, { runId: run.parent_run_id, actor: `run:${runId}`, reason: "child_ended", at }));
        }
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
  wake: { readonly runId: string; readonly actor: string; readonly reason: string; readonly at: string },
): ReadonlyArray<FactoryEventEnvelope> =>
  transitionEvents(
    transitionRun(db, {
      ...wake,
      from: ["sleeping", "waiting-human-review"],
      to: "queued",
      kind: "wake",
      set: CLEAR_RUN_LEASE,
      sideWrites: () => {
        supersedePendingApprovals(db, wake.runId, wake.at);
        return {};
      },
    }),
  );
