/**
 * Cancelling and terminating runs (INV-DUR-007..009).
 *
 * - Cancel ends a run that no worker holds (queued, sleeping, paused, waiting-human-review) at
 *   once. A running run keeps its lease: the cancel is recorded as one durable request (a delivered
 *   `__cancel` signal naming the actor and reason), and the attempt's completion ends it cancelled.
 * - Terminate ends any open run at once and takes it off its worker, whose later completion is then
 *   refused.
 * - Closing a run (cancelled, terminated or timed out) cancels its scheduled and running activities
 *   in the closing transaction (closeRunScope, INV-DUR-008); the terminal transition itself closes
 *   its children by their parent-close policy (INV-DUR-026, run-state-machine.ts).
 *
 * The free functions (`cancelRunInTransaction` among them) join the caller's transaction;
 * `requestRunCancel` and `terminateRun` are their own BEGIN IMMEDIATE transaction. Announcing the
 * returned events is the caller's job, after commit.
 */
import { Data, Effect } from "effect";
import { describeSqliteFailure, type ControlPlaneSqlite } from "@tx-agent-kit/runtime";
import type { WorkflowSignal } from "./durable-workflow";
import type { FactoryEventEnvelope } from "./instrumentation-schema";
import { closeRunScope, pendingCancelRequest, type RunControlRequest } from "./run-scope";
import {
  cancelRun,
  CLEAR_RUN_LEASE,
  OPEN_RUN_STATUSES,
  transitionEvents,
  transitionRun,
  type RunStatus,
} from "./run-state-machine";

export class RunCancellationError extends Data.TaggedError("RunCancellationError")<{
  readonly code: "not_found" | "conflict" | "db_error";
  readonly message: string;
}> {}

export type RunCancelOutcome =
  | {
      readonly status: "cancelled";
      readonly fromStatus: RunStatus;
      /** Every event the cancel recorded, in append order: the run's descendants' first, its own last. */
      readonly events: ReadonlyArray<FactoryEventEnvelope>;
    }
  | {
      readonly status: "cancel_requested";
      readonly fromStatus: "running";
      readonly signal: WorkflowSignal;
      /** True when the run already held a cancel request: it is returned and nothing is written. */
      readonly duplicate: boolean;
      readonly events: ReadonlyArray<FactoryEventEnvelope>;
    };

export interface RunTerminateOutcome {
  readonly fromStatus: RunStatus;
  /** Every event the termination recorded, in append order: the run's descendants' first, its own last. */
  readonly events: ReadonlyArray<FactoryEventEnvelope>;
}

/**
 * Close the scope of a running run that a completion has just ended cancelled because it held a
 * cancel request (INV-DUR-007), in the completion's transaction: consume the request and cancel its
 * open activities. Returns the request (who asked and why).
 */
export const finishCancelRequest = (db: ControlPlaneSqlite, runId: string, at: string): WorkflowSignal | undefined => {
  const request = pendingCancelRequest(db, runId);
  closeRunScope(db, runId, at);
  return request;
};

const refusal = (runId: string, currentStatus: string | null, action: string): RunCancellationError =>
  currentStatus === null
    ? new RunCancellationError({ code: "not_found", message: `Run "${runId}" not found` })
    : new RunCancellationError({
        code: "conflict",
        message: `Run "${runId}" is ${currentStatus} and cannot be ${action}`,
      });

const IMMEDIATE = { behavior: "immediate" } as const;

/** Run a transaction; a refusal it returns fails the effect, as does a SQLite error. */
const runTransaction = <A>(transaction: () => A | RunCancellationError): Effect.Effect<A, RunCancellationError> =>
  Effect.try({
    try: transaction,
    catch: (err) => new RunCancellationError(describeSqliteFailure("tx", err instanceof Error ? err : String(err))),
  }).pipe(
    Effect.flatMap((result) => (result instanceof RunCancellationError ? Effect.fail(result) : Effect.succeed(result))),
  );

/**
 * Cancel a run inside the caller's transaction (INV-DUR-007, INV-DUR-008). A run no worker holds
 * ends cancelled at once, with its scope closed in the same transaction. A running run keeps its
 * lease and gets one durable cancel request; asking again returns that request. A finished run is
 * a conflict, a missing one not_found; both are returned, not thrown, and write nothing.
 */
export const cancelRunInTransaction = (
  db: ControlPlaneSqlite,
  request: RunControlRequest,
): RunCancelOutcome | RunCancellationError => {
  const result = cancelRun(db, request, () => closeRunScope(db, request.runId, request.at));
  switch (result.kind) {
    case "cancelled":
      return { status: "cancelled", fromStatus: result.fromStatus, events: result.events };
    case "requested":
      return {
        status: "cancel_requested",
        fromStatus: "running",
        signal: result.signal,
        duplicate: result.duplicate,
        events: result.events,
      };
    case "refused":
      return refusal(request.runId, result.currentStatus, "cancelled");
  }
};

/** Cancel a run in its own BEGIN IMMEDIATE transaction; see cancelRunInTransaction. */
export const requestRunCancel = (
  db: ControlPlaneSqlite,
  request: RunControlRequest,
): Effect.Effect<RunCancelOutcome, RunCancellationError> =>
  runTransaction(() => db.transaction((tx) => cancelRunInTransaction(tx, request), IMMEDIATE));

/**
 * Terminate a run (INV-DUR-009, INV-DUR-008): any open run ends terminated at once, off its worker,
 * with the actor and reason in its event and its scope closed in the same transaction. Its former
 * worker's completion is then refused, because it no longer holds the lease. A finished run is a
 * conflict, so terminating twice records one event.
 */
export const terminateRun = (
  db: ControlPlaneSqlite,
  request: RunControlRequest,
): Effect.Effect<RunTerminateOutcome, RunCancellationError> =>
  runTransaction(() =>
    db.transaction((tx): RunTerminateOutcome | RunCancellationError => {
      const result = transitionRun(tx, {
        runId: request.runId,
        from: OPEN_RUN_STATUSES,
        to: "terminated",
        kind: "terminate",
        actor: request.actor,
        reason: request.reason,
        set: CLEAR_RUN_LEASE,
        at: request.at,
        sideWrites: () => closeRunScope(tx, request.runId, request.at, "terminated"),
      });
      return result.ok
        ? { fromStatus: result.fromStatus, events: transitionEvents(result) }
        : refusal(request.runId, result.currentStatus, "terminated");
    }, IMMEDIATE),
  );
