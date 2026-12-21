/**
 * The run execution timeout (INV-DUR-010), as Temporal's WorkflowExecutionTimeout: opt-in per run.
 * A run created with `execution_timeout_sec` ends timed_out once that long has passed since its
 * creation or its latest reset (a resume starts a fresh period), whatever it is doing: queued,
 * running, sleeping, paused or waiting for human review. Reason `execution_timeout`. A run without
 * one may run and wait for as long as it takes; a stuck attempt is caught by its lease instead.
 * A timed-out run ends off its worker, with its scope closed as a cancel closes it (INV-DUR-008).
 * The maintenance sweep calls it.
 */
import { sql } from "drizzle-orm";
import { Data, Effect, Schema } from "effect";
import { describeSqliteFailure, type ControlPlaneSqlite } from "@tx-agent-kit/runtime";
import type { FactoryEventEnvelope } from "./instrumentation-schema";
import { closeRunScope } from "./run-scope";
import { CLEAR_RUN_LEASE, OPEN_RUN_STATUSES, RUN_STATUSES, transitionRun } from "./run-state-machine";

export class RunTimeoutError extends Data.TaggedError("RunTimeoutError")<{
  readonly code: "conflict" | "db_error";
  readonly message: string;
}> {}

export interface RunTimeoutOptions {
  readonly now: Date;
  /** Runs timed out per call, so one sweep never holds the write lock for long; the next sweep takes the rest. */
  readonly batchSize: number;
}

export interface RunTimeoutResult {
  readonly timedOutRunIds: ReadonlyArray<string>;
  /** Every event recorded, in append order, for the caller to announce. */
  readonly events: ReadonlyArray<FactoryEventEnvelope>;
}

/** The actor and reason a run timeout records. */
export const RUN_TIMEOUT_ACTOR = "system:run_timeout";
export const RUN_TIMEOUT_REASON = "execution_timeout";

const ExpiredRows = Schema.Array(Schema.Struct({ id: Schema.String, status: Schema.Literals(RUN_STATUSES) }));

/**
 * Time out every open run whose execution timeout has passed at `now`: oldest deadline first, at
 * most `batchSize`, in one BEGIN IMMEDIATE transaction.
 */
export const timeOutExpiredRuns = (
  db: ControlPlaneSqlite,
  { now, batchSize }: RunTimeoutOptions,
): Effect.Effect<RunTimeoutResult, RunTimeoutError> =>
  Effect.try({
    try: () =>
      db.transaction(
        (tx): RunTimeoutResult => {
          const at = now.toISOString();
          const expired = Schema.decodeUnknownSync(ExpiredRows)(
            tx.all(sql`SELECT id, status FROM (
                SELECT r.id, r.status, strftime('%Y-%m-%dT%H:%M:%fZ', MAX(r.created_at, COALESCE((SELECT MAX(e.occurred_at)
                  FROM factory_events e WHERE e.run_id = r.id AND e.event_type = 'run_reset'), r.created_at)),
                  '+' || r.execution_timeout_sec || ' seconds') AS deadline
                FROM factory_runs r
                WHERE r.execution_timeout_sec IS NOT NULL AND r.status IN (${sql.join(
                  OPEN_RUN_STATUSES.map((status) => sql`${status}`),
                  sql`, `,
                )})
              )
              WHERE deadline <= ${at}
              ORDER BY deadline ASC, id ASC
              LIMIT ${Math.max(1, Math.floor(batchSize))}`),
          );
          const events: Array<FactoryEventEnvelope> = [];
          const timedOutRunIds: Array<string> = [];
          for (const { id, status } of expired) {
            const result = transitionRun(tx, {
              runId: id,
              from: [status],
              to: "timed_out",
              kind: "timeout",
              actor: RUN_TIMEOUT_ACTOR,
              reason: RUN_TIMEOUT_REASON,
              set: CLEAR_RUN_LEASE,
              at,
              sideWrites: () => closeRunScope(tx, id, at, "timed_out"),
            });
            // A run an earlier timeout in this batch already closed (as a descendant) is skipped.
            if (!result.ok) continue;
            timedOutRunIds.push(id);
            events.push(...result.relatedEvents, result.event);
          }
          return { timedOutRunIds, events };
        },
        { behavior: "immediate" },
      ),
    catch: (err) => new RunTimeoutError(describeSqliteFailure("tx", err instanceof Error ? err : String(err))),
  });
