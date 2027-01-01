/**
 * Explicit worker lifecycle and lease-renewal state machines.
 *
 * Replaces scattered boolean/counter flags in worker-loop.ts so illegal states
 * (claiming while draining, double-settling a claim, negative slot counts, or
 * renewing after stop) are unrepresentable.
 */
import {
  type AttemptAbortReason,
  leaseRenewalAbort,
  nextRenewDelayMs,
} from "@factorify/application/control-plane/worker";
import { Deferred, Effect } from "effect";
import type { ControlPlaneClient } from "./client";

/** Explicit worker phase. A worker only moves forward: running -> draining -> deregistered. */
export type WorkerPhase =
  | { readonly _tag: "running"; readonly claiming: boolean; readonly inFlight: number }
  | { readonly _tag: "draining"; readonly reason: "outdated" | "stop"; readonly inFlight: number; readonly awaitingDeregister: number }
  | { readonly _tag: "deregistered"; readonly inFlight: number };

export interface TrackedAttempt {
  readonly abort: (reason: AttemptAbortReason) => void;
  readonly over: Deferred.Deferred<void>;
}

/** Handle for one claimed poll slot; `settleClaim` and `releaseSlot` are each idempotent. */
export interface PollSlot {
  readonly settleClaim: () => void;
  readonly releaseSlot: () => void;
}

export const makeWorkerLifecycle = (maxConcurrency: number) => {
  let phase: WorkerPhase = { _tag: "running", claiming: false, inFlight: 0 };
  const underWay = new Map<string, TrackedAttempt>();

  const currentPhase = (): WorkerPhase => phase;
  const isDraining = (): boolean => phase._tag !== "running";
  const inFlight = (): number => phase.inFlight;
  const awaitingDeregister = (): number => (phase._tag === "draining" ? phase.awaitingDeregister : 0);

  const canBeginClaim = (): boolean =>
    phase._tag === "running" && !phase.claiming && phase.inFlight < maxConcurrency;

  /**
   * Reserve a poll slot and enter claiming mode. Returns undefined when the worker
   * is draining, already claiming, or at maxConcurrency.
   */
  const beginClaim = (): PollSlot | undefined => {
    if (phase._tag !== "running" || phase.claiming || phase.inFlight >= maxConcurrency) return undefined;
    phase = { _tag: "running", claiming: true, inFlight: phase.inFlight + 1 };
    let claimSettled = false;
    let slotReleased = false;
    return {
      settleClaim: () => {
        if (claimSettled) return;
        claimSettled = true;
        if (phase._tag === "running") phase = { ...phase, claiming: false };
      },
      releaseSlot: () => {
        if (slotReleased) return;
        slotReleased = true;
        const nextInFlight = Math.max(0, phase.inFlight - 1);
        if (phase._tag === "running") {
          phase = { _tag: "running", claiming: claimSettled ? phase.claiming : false, inFlight: nextInFlight };
        } else {
          phase = { ...phase, inFlight: nextInFlight };
        }
        claimSettled = true;
      },
    };
  };

  /** Transition to draining. Returns true only on the first transition out of `running`. */
  const beginDrain = (reason: "outdated" | "stop"): boolean => {
    if (phase._tag !== "running") return false;
    phase = { _tag: "draining", reason, inFlight: phase.inFlight, awaitingDeregister: 0 };
    return true;
  };

  /** Track a shutdown-aborted attempt that waits for deregister before reporting owed spend. */
  const trackAwaitingDeregister = (delta: 1 | -1): void => {
    if (phase._tag !== "draining") return;
    phase = { ...phase, awaitingDeregister: Math.max(0, phase.awaitingDeregister + delta) };
  };

  /** Mark the worker deregistered on the control plane. */
  const markDeregistered = (): void => {
    phase = { _tag: "deregistered", inFlight: phase.inFlight };
  };

  /** Register an attempt for a run, aborting any superseded attempt for the same run. */
  const registerAttempt = (runId: string, attempt: TrackedAttempt): TrackedAttempt | undefined => {
    const older = underWay.get(runId);
    older?.abort("lease_lost");
    underWay.set(runId, attempt);
    return older;
  };

  const isAttemptReplaced = (runId: string, over: Deferred.Deferred<void>): boolean =>
    underWay.get(runId)?.over !== over;

  const clearAttempt = (over: Deferred.Deferred<void>): void => {
    for (const [runId, each] of underWay) {
      if (each.over === over) underWay.delete(runId);
    }
  };

  const hasUnderWay = (runId: string): boolean => underWay.has(runId);

  const abortAllAttempts = (reason: AttemptAbortReason): void => {
    for (const { abort } of underWay.values()) abort(reason);
  };

  return {
    currentPhase,
    isDraining,
    inFlight,
    awaitingDeregister,
    canBeginClaim,
    beginClaim,
    beginDrain,
    trackAwaitingDeregister,
    markDeregistered,
    registerAttempt,
    isAttemptReplaced,
    clearAttempt,
    hasUnderWay,
    abortAllAttempts,
  };
};

export type WorkerLifecycle = ReturnType<typeof makeWorkerLifecycle>;

/** Explicit lease-renewal state machine for one claimed attempt. */
type LeaseState =
  | { readonly _tag: "idle" }
  | {
      readonly _tag: "active";
      readonly grantedTtlSec: number | undefined;
      readonly renewTimer: ReturnType<typeof setTimeout> | undefined;
      readonly expiryTimer: ReturnType<typeof setTimeout> | undefined;
    }
  | { readonly _tag: "stopped" };

export interface LeaseKeeperOptions {
  readonly runId: string;
  readonly attempt: number;
  readonly leaseRenewIntervalMs: number;
  readonly client: Pick<ControlPlaneClient, "renewLease">;
  readonly runPromise: (effect: Effect.Effect<void>) => Promise<void>;
  readonly onAbort: (reason: AttemptAbortReason) => void;
  readonly clock?: () => number;
}

/** Keeps a single attempt's lease renewed until stopped or lost. */
export const makeLeaseKeeper = (opts: LeaseKeeperOptions) => {
  const now = opts.clock ?? Date.now;
  let state: LeaseState = { _tag: "idle" };

  const clearTimers = (current: LeaseState): void => {
    if (current._tag !== "active") return;
    clearTimeout(current.renewTimer);
    clearTimeout(current.expiryTimer);
  };

  const applyGrant = (askedAt: number, ttlSec: number | undefined): void => {
    if (state._tag !== "active") return;
    const grantedTtlSec = ttlSec ?? state.grantedTtlSec;
    if (grantedTtlSec === undefined) {
      state = { ...state, grantedTtlSec };
      return;
    }
    clearTimeout(state.expiryTimer);
    const delayMs = Math.max(0, askedAt + grantedTtlSec * 1000 - now());
    const expiryTimer = setTimeout(() => opts.onAbort("lease_lost"), delayMs);
    state = { ...state, grantedTtlSec, expiryTimer };
  };

  const scheduleNextRenewal = (): void => {
    if (state._tag !== "active") return;
    const delayMs = nextRenewDelayMs(opts.leaseRenewIntervalMs, state.grantedTtlSec);
    const renewTimer = setTimeout(renewOnce, delayMs);
    state = { ...state, renewTimer };
  };

  const renewOnce = (): void => {
    if (state._tag !== "active") return;
    const askedAt = now();
    void opts.runPromise(
      opts.client.renewLease(opts.runId, opts.attempt).pipe(
        Effect.tap((response) =>
          Effect.sync(() => {
            const abortReason = leaseRenewalAbort(response);
            if (abortReason === undefined) applyGrant(askedAt, response.leaseTtlSec);
            else opts.onAbort(abortReason);
          }),
        ),
        Effect.ignore,
        Effect.ensuring(Effect.sync(scheduleNextRenewal)),
      ),
    );
  };

  const start = (askedAt: number, initialTtlSec: number | undefined): void => {
    if (state._tag !== "idle") return;
    state = { _tag: "active", grantedTtlSec: undefined, renewTimer: undefined, expiryTimer: undefined };
    applyGrant(askedAt, initialTtlSec);
    renewOnce();
  };

  const stop = (): void => {
    clearTimers(state);
    state = { _tag: "stopped" };
  };

  return {
    start,
    stop,
    isActive: () => state._tag === "active",
  };
};
