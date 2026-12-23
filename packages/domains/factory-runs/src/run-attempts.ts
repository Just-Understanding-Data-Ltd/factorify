/**
 * The durable record of each claimed attempt of a run: one run_activities row of kind "attempt"
 * per (run, attempt), opened in the claim transaction and closed with its outcome when the attempt
 * completes or loses its lease, together with one run_attempt_closed event that names the attempt,
 * the worker that held it and the outcome. Both join the caller's transaction.
 */
import { and, asc, eq, ne, sql } from "drizzle-orm";
import { Option, Schema } from "effect";
import { type ControlPlaneSqlite, idsOf } from "@factorify/runtime";
import { appendFactoryEvent } from "./factory-event-log";
import { makeFactoryEventEnvelope } from "./instrumentation";
import type { FactoryEventEnvelope } from "./instrumentation-schema";
import { runActivities } from "./schema";

/** run_activities.activity_kind of an attempt record. */
export const ATTEMPT_ACTIVITY_KIND = "attempt";

/**
 * How an attempt ended. A lost lease requeues or dead-letters the run; a completion passes or fails
 * it, or reports a retryable failure that requeues it (retried). A worker that is stopped hands it back
 * (released). An attempt that reached a review (suspended) or a stage for another worker (handed_on) did
 * its part.
 */
export type AttemptOutcome = "requeued" | "dead_lettered" | "released" | "retried" | "cancelled" | "passed" | "failed" | "suspended" | "handed_on";

const ATTEMPT_STATUS: { readonly [Outcome in AttemptOutcome]: "timed_out" | "cancelled" | "completed" | "failed" } = {
  requeued: "timed_out",
  dead_lettered: "timed_out",
  released: "cancelled",
  retried: "failed",
  cancelled: "cancelled",
  passed: "completed",
  failed: "failed",
  suspended: "completed",
  handed_on: "completed",
};

const attemptKey = (runId: string, attempt: number): string => `${runId}:attempt:${attempt}`;

export interface OpenedAttempt {
  readonly runId: string;
  readonly attempt: number;
  readonly workerId: string;
  readonly stageId: string;
  readonly at: string;
}

/** Record that `workerId` started attempt `attempt` of a run. */
export const openAttempt = (db: ControlPlaneSqlite, attempt: OpenedAttempt): void => {
  db.insert(runActivities)
    .values({
      id: `att_${attempt.runId}_${attempt.attempt}`,
      run_id: attempt.runId,
      stage_id: attempt.stageId,
      activity_name: ATTEMPT_ACTIVITY_KIND,
      activity_kind: ATTEMPT_ACTIVITY_KIND,
      attempt: attempt.attempt,
      status: "running",
      worker_id: attempt.workerId,
      idempotency_key: attemptKey(attempt.runId, attempt.attempt),
      scheduled_at: attempt.at,
      started_at: attempt.at,
      created_at: attempt.at,
      updated_at: attempt.at,
    })
    .onConflictDoNothing()
    .run();
};

/** When an attempt was claimed, if it was recorded. */
export const attemptStartedAt = (db: ControlPlaneSqlite, runId: string, attempt: number): string | undefined =>
  db
    .select({ startedAt: runActivities.started_at })
    .from(runActivities)
    .where(and(eq(runActivities.run_id, runId), eq(runActivities.idempotency_key, attemptKey(runId, attempt))))
    .get()?.startedAt ?? undefined;

/** The failure a worker reported. */
const FailureSchema = Schema.Struct({
  errorSignature: Schema.optional(Schema.String),
  errorMessage: Schema.optional(Schema.String),
  /** What failed the workflow, by its name. */
  errorStep: Schema.optional(Schema.String),
  /** The step that failed had a cost by then. */
  paid: Schema.optional(Schema.Boolean),
});
type AttemptFailure = typeof FailureSchema.Type;

/** The failure that an attempt recorded, if any. */
export const decodeFailure = Schema.decodeUnknownOption(Schema.fromJsonString(FailureSchema));
const decodeOutcome = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ outcome: Schema.String })));

/** An attempt that is over, as its record says. */
export interface EndedAttempt {
  readonly attempt: number;
  readonly workerId: string | null;
  /** An `AttemptOutcome`, or how the run closed over it. */
  readonly outcome: string;
  readonly failure: AttemptFailure | undefined;
}

/** How a run's attempts ended, the first one first. The one under way is not among them. */
export const endedAttempts = (db: ControlPlaneSqlite, runId: string): ReadonlyArray<EndedAttempt> =>
  db
    .select()
    .from(runActivities)
    .where(and(eq(runActivities.run_id, runId), eq(runActivities.activity_kind, ATTEMPT_ACTIVITY_KIND), ne(runActivities.status, "running")))
    .orderBy(asc(runActivities.attempt))
    .all()
    .map((row) => ({
      attempt: row.attempt,
      workerId: row.worker_id,
      outcome: Option.match(decodeOutcome(row.output_json), { onNone: () => row.status, onSome: ({ outcome }) => outcome }),
      failure: Option.getOrUndefined(decodeFailure(row.failure_json)),
    }));

export interface ClosedAttempt {
  readonly runId: string;
  readonly factoryId: string;
  readonly queueId: string;
  readonly stageId: string;
  readonly attempt: number;
  /** The worker that held the attempt's lease. */
  readonly workerId: string;
  readonly outcome: AttemptOutcome;
  /** The failure the worker reported, recorded on a failed or retried attempt (INV-DISPATCH-010). */
  readonly failure?: AttemptFailure | undefined;
  readonly actor: string;
  readonly at: string;
}

/**
 * Close attempt `attempt` with its outcome and append its run_attempt_closed event. An attempt
 * that is already closed keeps its first outcome. Returns the event, for the caller to announce
 * once its transaction commits.
 */
export const closeAttempt = (db: ControlPlaneSqlite, closed: ClosedAttempt): FactoryEventEnvelope => {
  db.update(runActivities)
    .set({
      status: ATTEMPT_STATUS[closed.outcome],
      completed_at: closed.at,
      duration_ms: sql`MAX(0, CAST(ROUND((julianday(${closed.at}) - julianday(${runActivities.started_at})) * 86400000) AS INTEGER))`,
      output_json: JSON.stringify({ outcome: closed.outcome }),
      failure_json: closed.failure === undefined ? null : JSON.stringify(closed.failure),
      updated_at: closed.at,
    })
    .where(
      and(
        eq(runActivities.run_id, closed.runId),
        eq(runActivities.idempotency_key, attemptKey(closed.runId, closed.attempt)),
        eq(runActivities.status, "running"),
      ),
    )
    .run();
  return appendFactoryEvent(
    db,
    makeFactoryEventEnvelope({
      eventType: "run_attempt_closed",
      actor: closed.actor,
      runId: closed.runId,
      factoryId: closed.factoryId,
      queueId: closed.queueId,
      stageId: closed.stageId,
      workerId: closed.workerId,
      occurredAt: closed.at,
      payload: { attempt: closed.attempt, previousWorkerId: closed.workerId, outcome: closed.outcome },
    }),
  ).event;
};

/**
 * Whether `workerId` holds the lease of a running run for its current attempt `attempt` at `at`. A
 * lease that has expired is no longer held, even before the reaper releases the run, as renewal and
 * completion already treat it (INV-DISPATCH-002).
 */
export const holdsRunLease = (
  db: ControlPlaneSqlite,
  lease: { readonly runId: string; readonly workerId: string; readonly attempt: number; readonly at: string },
): boolean =>
  idsOf(
    db,
    sql`SELECT id FROM factory_runs
      WHERE id = ${lease.runId} AND status = 'running' AND leased_by_worker = ${lease.workerId}
        AND attempts = ${lease.attempt} AND lease_expires_at > ${lease.at}`,
  ).length > 0;
