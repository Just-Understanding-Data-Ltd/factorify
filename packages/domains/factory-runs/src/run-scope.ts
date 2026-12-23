/**
 * What a run holds open beside its status, and the table writes that close it: its pending approval
 * gates, its cancel request, its scheduled and running activities, and the child_workflow activity
 * its parent waits on.
 *
 * These write rows only, never a run's status, so the run state machine's terminal transition can
 * use them (it settles a child's parent activity and closes children by their parent-close policy)
 * without importing anything that transitions runs. Every function joins the caller's transaction.
 */
import { and, asc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { Option, Schema } from "effect";
import { type ControlPlaneSqlite, decodeJson, newId } from "@factorify/runtime";
import { type EntryOutcome, EntryErrorSchema } from "@factorify/sdk/protocol";
import { appendFactoryEvent } from "./factory-event-log";
import { makeFactoryEventEnvelope } from "./instrumentation";
import type { FactoryEventEnvelope } from "./instrumentation-schema";
import type { WorkflowSignal } from "./durable-workflow";
import type { TerminalRunStatus } from "./run-status";
import { ATTEMPT_ACTIVITY_KIND } from "./run-attempts";
import { findEntry } from "./run-entries";
import { approvalGates, runActivities, workflowSignals } from "./schema";

/** How deep sub-workflows may nest below a root run, and how far a closing run's reach goes down. */
export const MAX_WORKFLOW_DEPTH = 8;

/** A running run's pending cancel request (INV-DUR-007). */
const CANCEL_SIGNAL_NAME = "__cancel";

/** Who closes a run, why and when. */
export interface RunControlRequest {
  readonly runId: string;
  readonly actor: string;
  readonly reason?: string | undefined;
  readonly at: string;
}

const RunHeadRows = Schema.Array(Schema.Struct({ factory_id: Schema.String, queue_id: Schema.String }));

const runHead = (db: ControlPlaneSqlite, runId: string) =>
  Schema.decodeUnknownSync(RunHeadRows)(db.all(sql`SELECT factory_id, queue_id FROM factory_runs WHERE id = ${runId}`))[0];

/** Time out every signal a run still waits on: a finished run awaits nothing more (INV-DUR-011). */
export const timeOutWaitingSignals = (db: ControlPlaneSqlite, runId: string): void => {
  db.update(workflowSignals)
    .set({ status: "timed_out" })
    .where(and(eq(workflowSignals.run_id, runId), eq(workflowSignals.status, "waiting")))
    .run();
};

/**
 * Record which signals a run that has just ended never used, if there are any (INV-DUR-051): those that nobody
 * waited for, and those that answered a wait its workflow had `givenUp`. They stay as they are, for a run that is resumed.
 */
export const recordUnusedSignals = (
  db: ControlPlaneSqlite,
  run: { readonly runId: string; readonly factoryId: string; readonly queueId: string; readonly actor: string; readonly at: string },
  givenUp: ReadonlyArray<string> = [],
): FactoryEventEnvelope | undefined => {
  const { runId, at, ...about } = run;
  const nobodys = db
    .select({ name: workflowSignals.signal_name })
    .from(workflowSignals)
    .where(and(eq(workflowSignals.run_id, runId), eq(workflowSignals.status, "delivered"), isNull(workflowSignals.approval_id)))
    .orderBy(asc(sql`rowid`))
    .all()
    // The control plane's own begin like this.
    .filter(({ name }) => !name.startsWith("__"));
  const tooLate = givenUp.filter((name) => {
    const entry = findEntry(db, runId, name);
    return entry?.kind === "signal" && entry.finished_seq !== null;
  });
  const signals = [...new Set([...nobodys.map(({ name }) => name), ...tooLate])];
  if (signals.length === 0) return undefined;
  return appendFactoryEvent(
    db,
    makeFactoryEventEnvelope({ ...about, eventType: "signals_unused", runId, occurredAt: at, payload: { signals: JSON.stringify(signals) } }),
  ).event;
};

/** Supersede the pending gates `which` selects, timing out their approval waiters with them. */
const supersedeGates = (db: ControlPlaneSqlite, which: SQL | undefined, at: string): void => {
  const pending = and(which, eq(approvalGates.status, "pending"));
  db.update(workflowSignals)
    .set({ status: "timed_out" })
    .where(
      and(
        eq(workflowSignals.status, "waiting"),
        inArray(workflowSignals.approval_id, db.select({ id: approvalGates.id }).from(approvalGates).where(pending)),
      ),
    )
    .run();
  db.update(approvalGates).set({ status: "superseded", resolved_at: at }).where(pending).run();
};

/**
 * Supersede every pending gate of a run, or of one review of it: a resumed run no longer waits on them. Their
 * approval waiters time out with them, so a reviewer's next signal reaches the gate the run waits on now.
 */
export const supersedePendingApprovals = (db: ControlPlaneSqlite, runId: string, at: string, gateId?: string): void =>
  supersedeGates(db, and(eq(approvalGates.run_id, runId), gateId === undefined ? undefined : eq(approvalGates.gate_id, gateId)), at);

/** Supersede one pending gate whose run no longer waits on it (INV-DUR-017), timing out its waiter. */
export const supersedeApprovalGate = (db: ControlPlaneSqlite, approvalId: string, at: string): void =>
  supersedeGates(db, eq(approvalGates.id, approvalId), at);

/**
 * The first signal of a run, of those whose name matches and that stand at `status`. The order they were stored in
 * counts, and not when they say they were sent: a clock can go back.
 */
export const oldestSignal = (
  db: ControlPlaneSqlite,
  runId: string,
  name: SQL | undefined,
  status: WorkflowSignal["status"],
): WorkflowSignal | undefined =>
  db
    .select()
    .from(workflowSignals)
    .where(and(eq(workflowSignals.run_id, runId), name, eq(workflowSignals.status, status)))
    .orderBy(asc(sql`rowid`))
    .limit(1)
    .get();

/** Mark a signal taken: nothing else gets it. */
export const consumeSignal = (db: ControlPlaneSqlite, signalId: string, at: string): void => {
  db.update(workflowSignals).set({ status: "consumed", consumed_at: at }).where(eq(workflowSignals.id, signalId)).run();
};

/** Set aside a signal that does not fit what the workflow waits for, which nothing gets then. Returns the event of it. */
export const refuseSignal = (db: ControlPlaneSqlite, signal: WorkflowSignal, reason: string, at: string): FactoryEventEnvelope => {
  const { id, run_id: runId, signal_name: signalName, sender } = signal;
  db.update(workflowSignals).set({ status: "refused" }).where(eq(workflowSignals.id, id)).run();
  const run = runHead(db, runId);
  return appendFactoryEvent(
    db,
    makeFactoryEventEnvelope({
      eventType: "workflow_signal_refused",
      actor: sender,
      runId,
      ...(run ? { factoryId: run.factory_id, queueId: run.queue_id } : {}),
      stageId: signalName,
      occurredAt: at,
      payload: { signalId: id, signalName, reason },
    }),
  ).event;
};

type NewSignal = typeof workflowSignals.$inferInsert;

/** Record a signal, or a waiter for one, and return its row. */
export const insertSignal = (
  db: ControlPlaneSqlite,
  signal: Omit<NewSignal, "id" | "deferred_token"> & Partial<Pick<NewSignal, "id" | "deferred_token">>,
): WorkflowSignal => {
  const { id = newId("sig") } = signal;
  return db
    .insert(workflowSignals)
    .values({ deferred_token: `signal:${signal.run_id}:${signal.signal_name}:${id}`, ...signal, id })
    .returning()
    .get();
};

const isCancelRequest = eq(workflowSignals.signal_name, CANCEL_SIGNAL_NAME);

/** The run's pending cancel request: its delivered `__cancel` signal, if it has one. */
export const pendingCancelRequest = (db: ControlPlaneSqlite, runId: string): WorkflowSignal | undefined =>
  oldestSignal(db, runId, isCancelRequest, "delivered");

/**
 * Close what a run that has just been cancelled, terminated or timed out leaves open, apart from
 * its children (INV-DUR-008): its pending gates (and their waiters), its cancel request and its
 * scheduled and running activities. Returns the detail its closing event records.
 */
export const closeRunScope = (
  db: ControlPlaneSqlite,
  runId: string,
  at: string,
  outcome: "cancelled" | "terminated" | "timed_out" = "cancelled",
): { readonly cancelledActivities: number } => {
  supersedePendingApprovals(db, runId, at);
  db.update(workflowSignals)
    .set({ status: "consumed", consumed_at: at })
    .where(and(eq(workflowSignals.run_id, runId), isCancelRequest, eq(workflowSignals.status, "delivered")))
    .run();
  // The attempt a worker was running says why it ended, before the rest are simply cancelled.
  const attempt = db
    .update(runActivities)
    .set({
      status: outcome === "timed_out" ? "timed_out" : "cancelled",
      output_json: JSON.stringify({ outcome }),
      completed_at: at,
      updated_at: at,
    })
    .where(
      and(eq(runActivities.run_id, runId), eq(runActivities.activity_kind, ATTEMPT_ACTIVITY_KIND), eq(runActivities.status, "running")),
    )
    .run();
  const cancelled = db
    .update(runActivities)
    .set({ status: "cancelled", completed_at: at, updated_at: at })
    .where(and(eq(runActivities.run_id, runId), inArray(runActivities.status, ["scheduled", "running"])))
    .run();
  return { cancelledActivities: Number(attempt.changes) + Number(cancelled.changes) };
};

/** Record a durable cancel request on a running run, unless it already holds one. */
export const recordCancelRequest = (
  db: ControlPlaneSqlite,
  request: RunControlRequest,
): { readonly signal: WorkflowSignal; readonly duplicate: boolean; readonly event?: FactoryEventEnvelope } => {
  const existing = pendingCancelRequest(db, request.runId);
  if (existing) return { signal: existing, duplicate: true };
  const { runId, actor, reason, at } = request;
  const id = newId("sig");
  const signal = insertSignal(db, {
    id,
    run_id: runId,
    signal_name: CANCEL_SIGNAL_NAME,
    deferred_token: `cancel:${runId}:${id}`,
    status: "delivered",
    payload_json: JSON.stringify({ reason: reason ?? null }),
    sender: actor,
    note: reason,
    created_at: at,
    delivered_at: at,
  });
  const run = runHead(db, runId);
  const { event } = appendFactoryEvent(
    db,
    makeFactoryEventEnvelope({
      eventType: "run_cancel_requested",
      actor,
      runId,
      ...(run ? { factoryId: run.factory_id, queueId: run.queue_id } : {}),
      occurredAt: at,
      payload: { signalId: id, ...(reason !== undefined ? { reason } : {}) },
    }),
  );
  return { signal, duplicate: false, event };
};

/** What a child run produced, for the parent activity that waits on it. Left out, it is derived. */
export interface ChildRunResult {
  /** Recorded when the child passed. */
  readonly outputJson?: string | null | undefined;
  /** Recorded when the child failed; any other ending records why it ended. */
  readonly failureJson?: string | null | undefined;
  /** What the child's typed workflow returned, for a parent workflow that waits on it. */
  readonly value?: Schema.Json | undefined;
}

/** The status a child's parent activity settles as, for each terminal status the child ends in. */
const SETTLED_ACTIVITY_STATUS = {
  passed: "completed",
  failed: "failed",
  rejected: "failed",
  cancelled: "cancelled",
  terminated: "cancelled",
  timed_out: "timed_out",
} as const satisfies { readonly [Status in TerminalRunStatus]: string };

/**
 * Settle the child_workflow activity a parent waits on, once its child run has ended, in the
 * child's terminal transition (INV-DUR-025). A passed child completes it, a failed or rejected one
 * fails it, a cancelled or terminated one cancels it and a timed-out one times it out. Only an
 * activity that is not yet finished changes, so a child is settled exactly once, however often it
 * ends (a reset child ends again). The parent's history records the settlement; its event is
 * returned, or nothing when there was nothing to settle.
 */
export const settleChildActivity = (
  db: ControlPlaneSqlite,
  child: {
    readonly runId: string;
    readonly status: TerminalRunStatus;
    readonly actor: string;
    readonly reason?: string | undefined;
    readonly result?: ChildRunResult | undefined;
    readonly at: string;
  },
): FactoryEventEnvelope | undefined => {
  const { runId, status, result, at } = child;
  const activityStatus = SETTLED_ACTIVITY_STATUS[status];
  const why = JSON.stringify({ signature: status, message: child.reason ?? `Child run ${status}` });
  const settled = db
    .update(runActivities)
    .set({
      status: activityStatus,
      completed_at: at,
      duration_ms: sql`CAST(ROUND((julianday(${at}) - julianday(COALESCE(${runActivities.started_at}, ${runActivities.scheduled_at}))) * 86400000) AS INTEGER)`,
      output_json: activityStatus === "completed" ? (result?.outputJson ?? null) : null,
      failure_json: activityStatus === "completed" ? null : activityStatus === "failed" ? (result?.failureJson ?? why) : why,
      updated_at: at,
    })
    .where(
      and(
        eq(runActivities.child_run_id, runId),
        eq(runActivities.activity_kind, "child_workflow"),
        inArray(runActivities.status, ["scheduled", "running"]),
      ),
    )
    .returning({ id: runActivities.id, parentRunId: runActivities.run_id, stageId: runActivities.stage_id })
    .get();
  if (!settled) return undefined;
  const parent = runHead(db, settled.parentRunId);
  return appendFactoryEvent(
    db,
    makeFactoryEventEnvelope({
      eventType: activityStatus === "completed" ? "child_workflow_completed" : "child_workflow_failed",
      actor: child.actor,
      runId: settled.parentRunId,
      ...(parent ? { factoryId: parent.factory_id, queueId: parent.queue_id } : {}),
      stageId: settled.stageId,
      occurredAt: at,
      payload: { childRunId: runId, activityId: settled.id, childStatus: status, activityStatus },
    }),
  ).event;
};

const decodeFailure = Schema.decodeUnknownOption(Schema.fromJsonString(EntryErrorSchema));

/** How a child run's ending reads to the parent workflow that started it. */
export const childOutcome = (child: {
  readonly runId: string;
  readonly status: TerminalRunStatus;
  readonly reason?: string | undefined;
  readonly result?: ChildRunResult | undefined;
}): EntryOutcome => {
  const { runId, status, reason, result } = child;
  if (status === "passed") {
    return { ok: true, value: result?.value ?? Option.getOrElse(decodeJson(result?.outputJson), () => null) };
  }
  const reported = status === "failed" ? Option.getOrUndefined(decodeFailure(result?.failureJson)) : undefined;
  return {
    ok: false,
    error: reported ?? { signature: `child_${status}`, message: `Child run "${runId}" ended ${status}${reason ? `: ${reason}` : ""}` },
  };
};
