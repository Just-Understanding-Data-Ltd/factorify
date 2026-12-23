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
import type { Effect } from "effect";
import { type ControlPlaneError, type ControlPlaneSqlite, inTransaction, refuse } from "@factorify/runtime";
import type { FactoryEventEnvelope } from "./instrumentation-schema";
import { closeRunScope, type RunControlRequest } from "./run-scope";
import { cancelRun, CLEAR_RUN_LEASE, type RunCancelOutcome, transitionEvents, transitionRun } from "./run-state-machine";
import { OPEN_RUN_STATUSES, type RunStatus } from "./run-status";

export interface RunTerminateOutcome {
  readonly fromStatus: RunStatus;
  /** Every event the termination recorded, in append order: the run's descendants' first, its own last. */
  readonly events: ReadonlyArray<FactoryEventEnvelope>;
}

const refusal = (runId: string, currentStatus: string | null, action: string): ControlPlaneError =>
  currentStatus === null
    ? refuse("not_found", `Run "${runId}" not found`)
    : refuse("conflict", `Run "${runId}" is ${currentStatus} and cannot be ${action}`);

/**
 * Cancel a run inside the caller's transaction (INV-DUR-007, INV-DUR-008). A run no worker holds
 * ends cancelled at once, with its scope closed in the same transaction. A running run keeps its
 * lease and gets one durable cancel request; asking again returns that request. A finished run is
 * a conflict, a missing one not_found; both are returned, not thrown, and write nothing.
 */
export const cancelRunInTransaction = (
  db: ControlPlaneSqlite,
  request: RunControlRequest,
): RunCancelOutcome | ControlPlaneError => {
  const result = cancelRun(db, request);
  return result.status === "refused" ? refusal(request.runId, result.currentStatus, "cancelled") : result;
};

/** Cancel a run in its own BEGIN IMMEDIATE transaction; see cancelRunInTransaction. */
export const requestRunCancel = (
  db: ControlPlaneSqlite,
  request: RunControlRequest,
): Effect.Effect<RunCancelOutcome, ControlPlaneError> =>
  inTransaction(db, (tx) => cancelRunInTransaction(tx, request));

/**
 * Terminate a run (INV-DUR-009, INV-DUR-008): any open run ends terminated at once, off its worker,
 * with the actor and reason in its event and its scope closed in the same transaction. Its former
 * worker's completion is then refused, because it no longer holds the lease. A finished run is a
 * conflict, so terminating twice records one event.
 */
export const terminateRun = (
  db: ControlPlaneSqlite,
  request: RunControlRequest,
): Effect.Effect<RunTerminateOutcome, ControlPlaneError> =>
  inTransaction(db, (tx) => {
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
  });
