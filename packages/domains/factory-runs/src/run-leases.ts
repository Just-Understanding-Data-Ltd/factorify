/**
 * The leases of running runs: who holds one, renewing it, and taking runs off a worker that is gone. The functions
 * that write join the caller's transaction, and announcing the events they return is the caller's job, after it commits.
 */
import { and, desc, eq, gt, isNotNull, lte, type SQL } from "drizzle-orm";
import type { Effect } from "effect";
import { attempt, type ControlPlaneError, type ControlPlaneSqlite } from "@factorify/runtime";
import { WORKER_LOST } from "@factorify/sdk/protocol";
import type { FactoryEventEnvelope } from "./instrumentation-schema";
import { nextNotBefore, type RetryPolicy } from "./retry-policy";
import { closeAttempt } from "./run-attempts";
import { finishEntry, stepsUnderWay } from "./run-entries";
import { attemptsUsed } from "./run-progress";
import { closeRunScope, pendingCancelRequest } from "./run-scope";
import { CLEAR_RUN_LEASE, transitionEvents, transitionRun } from "./run-state-machine";
import { factoryRuns } from "./schema";

interface Lease {
  readonly workerId: string;
  readonly attempt: number;
  readonly at: string;
}

/**
 * SQL for "this worker holds the run's lease at `at`, for its current attempt". The instant a lease expires belongs
 * to expiry, even when the reaper has not come by yet (INV-DISPATCH-002, INV-DISPATCH-011).
 */
export const leaseFence = ({ workerId, attempt, at }: Lease): SQL | undefined =>
  and(eq(factoryRuns.leased_by_worker, workerId), eq(factoryRuns.attempts, attempt), gt(factoryRuns.lease_expires_at, at));

const heldBy = (runId: string, lease: Lease) => and(eq(factoryRuns.id, runId), eq(factoryRuns.status, "running"), leaseFence(lease));

/** Whether a worker holds the lease of a running run (INV-DISPATCH-002). */
export const holdsRunLease = (db: ControlPlaneSqlite, { runId, ...lease }: Lease & { readonly runId: string }): boolean =>
  db.select({ id: factoryRuns.id }).from(factoryRuns).where(heldBy(runId, lease)).get() !== undefined;

/** End the leases by `latest` that end later, as no lease is that long: a clock that was ahead dated them. A worker that lives renews its own before that. Joins the caller's transaction. */
export const putBackLeases = (db: ControlPlaneSqlite, latest: string): void => {
  db.update(factoryRuns)
    .set({ lease_expires_at: latest })
    .where(and(eq(factoryRuns.status, "running"), gt(factoryRuns.lease_expires_at, latest)))
    .run();
};

/** The answer to a lease renewal (INV-DISPATCH-002, 005). */
export interface LeaseRenewal {
  readonly renewed: boolean;
  /** The lease's new expiry, or null when the renewal was refused. */
  readonly leaseExpiresAt: string | null;
  /** True exactly when the run holds a pending cancel request. */
  readonly cancelRequested: boolean;
}

/** Extend a running run's lease by `leaseTtlSec`. Only the holder of its current attempt may, and only before the lease expires. */
export const renewRunLease = (
  db: ControlPlaneSqlite,
  workerId: string,
  { runId, attempt: held, leaseTtlSec, now }: { readonly runId: string; readonly attempt: number; readonly leaseTtlSec: number; readonly now: Date },
): LeaseRenewal => {
  const at = now.toISOString();
  const expires = new Date(now.getTime() + leaseTtlSec * 1000).toISOString();
  const { changes } = db
    .update(factoryRuns)
    .set({ lease_expires_at: expires, updated_at: at })
    .where(heldBy(runId, { workerId, attempt: held, at }))
    .run();
  const renewed = Number(changes) > 0;
  return { renewed, leaseExpiresAt: renewed ? expires : null, cancelRequested: pendingCancelRequest(db, runId) !== undefined };
};

/** What a lease release did: the runs it requeued, dead-lettered and cancelled, and the events to announce. */
interface LeaseRelease {
  readonly requeued: number;
  readonly deadLettered: number;
  /** Runs that held a pending cancel request and so ended cancelled (INV-DISPATCH-004). */
  readonly cancelled: number;
  /** Each run's transition and attempt-closed events, committed with the release. */
  readonly events: ReadonlyArray<FactoryEventEnvelope>;
}

/**
 * Take running runs off their worker (deregister, offline worker, expired lease, or a parent that goes on), each through
 * the run state machine. A run holding a pending cancel request ends cancelled with reason
 * cancel_requested and its scope closed (INV-DISPATCH-004). A worker that is stopped releases its runs,
 * which may be claimed again at once. A lost lease is a try, after which a run waits for the retry backoff
 * (not_before). At the retry policy's attempt limit the steps under way fail with worker_lost, for the
 * workflow to deal with; without any, the run is dead-lettered with max_attempts_exceeded
 * (INV-DISPATCH-051). Each attempt is closed with its outcome and its own event.
 */
export const releaseRuns = (
  db: ControlPlaneSqlite,
  {
    held,
    kind,
    actor,
    retry,
    now,
  }: {
    /** One run, the runs one worker holds, or those whose lease had expired at an instant. */
    readonly held: { readonly runId: string } | { readonly by: string } | { readonly expiredAt: string };
    /** A worker that is stopped releases them; from one that is gone they are reclaimed. */
    readonly kind: "release" | "reclaim";
    readonly actor: string;
    readonly retry: RetryPolicy;
    readonly now: Date;
  },
): LeaseRelease => {
  const at = now.toISOString();
  const running = db
    .select({
      id: factoryRuns.id,
      factoryId: factoryRuns.factory_id,
      queueId: factoryRuns.queue_id,
      stageId: factoryRuns.current_stage,
      attempt: factoryRuns.attempts,
      holder: factoryRuns.leased_by_worker,
    })
    .from(factoryRuns)
    .where(
      and(
        eq(factoryRuns.status, "running"),
        "runId" in held ? eq(factoryRuns.id, held.runId) : "by" in held ? eq(factoryRuns.leased_by_worker, held.by) : lte(factoryRuns.lease_expires_at, held.expiredAt),
      ),
    )
    .all();
  const counts = { requeued: 0, released: 0, dead_lettered: 0, cancelled: 0 };
  const events: Array<FactoryEventEnvelope> = [];
  for (const { id: runId, holder, ...run } of running) {
    const workerId = holder ?? "unknown";
    const cancelRequest = pendingCancelRequest(db, runId);
    const { used, made } = attemptsUsed(db, runId, { at });
    const isLastLost = cancelRequest === undefined && kind === "reclaim" && used >= retry.maxAttempts;
    const failing = isLastLost ? stepsUnderWay(db, { runId, attempt: run.attempt }) : [];
    const message = `Its worker, ${workerId}, went away, and no attempt was left after ${used}`;
    for (const step of failing) finishEntry(db, step, { outcome: { ok: false, error: { signature: WORKER_LOST, message } }, at });
    const outcome =
      cancelRequest !== undefined ? "cancelled" : kind === "release" ? "released" : isLastLost && failing.length === 0 ? "dead_lettered" : "requeued";
    const result = transitionRun(db, {
      runId,
      from: ["running"],
      actor,
      at,
      event: {
        stageId: run.stageId,
        workerId,
        ...(cancelRequest !== undefined ? { detail: { requestedBy: cancelRequest.sender, requestReason: cancelRequest.note } } : {}),
      },
      ...(outcome === "cancelled"
        ? { to: "cancelled", kind, reason: "cancel_requested", set: CLEAR_RUN_LEASE }
        : outcome === "dead_lettered"
          ? { to: "failed", kind: "dead_letter", set: { ...CLEAR_RUN_LEASE, last_error: "max_attempts_exceeded" } }
          : { to: "queued", kind, set: { ...CLEAR_RUN_LEASE, not_before: outcome === "released" ? null : nextNotBefore(failing.length > 0 ? 1 : made, retry, now) } }),
    });
    if (!result.ok) continue;
    counts[outcome] += 1;
    events.push(
      ...transitionEvents(result),
      // Closed before the cancelled run's scope, which would otherwise cancel the record without its outcome.
      closeAttempt(db, { ...run, runId, workerId, outcome, actor, at }),
    );
    if (outcome === "cancelled") closeRunScope(db, runId, at);
  }
  return { requeued: counts.requeued + counts.released, deadLettered: counts.dead_lettered, cancelled: counts.cancelled, events };
};

/** A run that a worker holds, and the step it is at. */
interface HeldRun {
  readonly runId: string;
  readonly title: string;
  readonly step: string;
}

/** Every running run that a worker holds, by worker, newest first. */
export const heldRuns = (db: ControlPlaneSqlite): Effect.Effect<ReadonlyMap<string, ReadonlyArray<HeldRun>>, ControlPlaneError> =>
  attempt("read the runs workers hold", () => {
    const byWorker = new Map<string, Array<HeldRun>>();
    const running = db
      .select({ workerId: factoryRuns.leased_by_worker, runId: factoryRuns.id, title: factoryRuns.title, step: factoryRuns.current_stage })
      .from(factoryRuns)
      .where(and(eq(factoryRuns.status, "running"), isNotNull(factoryRuns.leased_by_worker)))
      .orderBy(desc(factoryRuns.created_at), desc(factoryRuns.id))
      .all();
    for (const { workerId, ...run } of running) {
      if (workerId === null) continue;
      const held = byWorker.get(workerId);
      if (held) held.push(run);
      else byWorker.set(workerId, [run]);
    }
    return byWorker;
  });
