import { Deferred, Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import { makeLeaseKeeper, makeWorkerLifecycle } from "./worker-lifecycle";

describe("worker lifecycle state machine", () => {
  it("enforces single-claim concurrency and maxConcurrency capacity", () => {
    const lifecycle = makeWorkerLifecycle(2);
    expect(lifecycle.canBeginClaim()).toBe(true);

    const first = lifecycle.beginClaim();
    expect(first).toBeDefined();
    expect(lifecycle.inFlight()).toBe(1);
    // Cannot overlap claims while the first claim is still unsettled.
    expect(lifecycle.canBeginClaim()).toBe(false);
    expect(lifecycle.beginClaim()).toBeUndefined();

    // Settling the first claim allows a second claim up to maxConcurrency.
    first?.settleClaim();
    first?.settleClaim();
    expect(lifecycle.canBeginClaim()).toBe(true);

    const second = lifecycle.beginClaim();
    expect(second).toBeDefined();
    expect(lifecycle.inFlight()).toBe(2);
    second?.settleClaim();
    // At capacity: no third claim may start.
    expect(lifecycle.canBeginClaim()).toBe(false);
    expect(lifecycle.beginClaim()).toBeUndefined();

    // Releasing slots is idempotent and never drives inFlight negative.
    first?.releaseSlot();
    first?.releaseSlot();
    expect(lifecycle.inFlight()).toBe(1);
    expect(lifecycle.canBeginClaim()).toBe(true);

    second?.releaseSlot();
    expect(lifecycle.inFlight()).toBe(0);
  });

  it("moves forward only: running -> draining -> deregistered, refusing claims after drain", () => {
    const lifecycle = makeWorkerLifecycle(2);
    const slot = lifecycle.beginClaim();
    expect(slot).toBeDefined();

    expect(lifecycle.beginDrain("outdated")).toBe(true);
    expect(lifecycle.beginDrain("stop")).toBe(false);
    expect(lifecycle.isDraining()).toBe(true);
    expect(lifecycle.currentPhase()).toEqual({
      _tag: "draining",
      reason: "outdated",
      inFlight: 1,
      awaitingDeregister: 0,
    });

    // Claims are refused once draining even when slots are free.
    slot?.releaseSlot();
    expect(lifecycle.inFlight()).toBe(0);
    expect(lifecycle.beginClaim()).toBeUndefined();

    lifecycle.trackAwaitingDeregister(1);
    expect(lifecycle.awaitingDeregister()).toBe(1);
    lifecycle.trackAwaitingDeregister(-1);
    lifecycle.trackAwaitingDeregister(-1);
    expect(lifecycle.awaitingDeregister()).toBe(0);

    lifecycle.markDeregistered();
    expect(lifecycle.currentPhase()).toEqual({ _tag: "deregistered", inFlight: 0 });
    expect(lifecycle.awaitingDeregister()).toBe(0);
  });

  it("replaces and aborts an older attempt for the same run id", () => {
    const lifecycle = makeWorkerLifecycle(2);
    const abortFirst = vi.fn<(reason: string) => void>();
    const firstOver = Deferred.makeUnsafe<void>();
    const secondOver = Deferred.makeUnsafe<void>();

    expect(lifecycle.registerAttempt("run_1", { abort: abortFirst, over: firstOver })).toBeUndefined();
    expect(lifecycle.hasUnderWay("run_1")).toBe(true);
    expect(lifecycle.isAttemptReplaced("run_1", firstOver)).toBe(false);

    const abortSecond = vi.fn<(reason: string) => void>();
    const replaced = lifecycle.registerAttempt("run_1", { abort: abortSecond, over: secondOver });
    expect(replaced?.over).toBe(firstOver);
    expect(abortFirst).toHaveBeenCalledWith("lease_lost");
    expect(lifecycle.isAttemptReplaced("run_1", firstOver)).toBe(true);
    expect(lifecycle.isAttemptReplaced("run_1", secondOver)).toBe(false);

    // Clearing the superseded attempt does not evict the newer one.
    lifecycle.clearAttempt(firstOver);
    expect(lifecycle.hasUnderWay("run_1")).toBe(true);

    lifecycle.abortAllAttempts("shutdown");
    expect(abortSecond).toHaveBeenCalledWith("shutdown");

    lifecycle.clearAttempt(secondOver);
    expect(lifecycle.hasUnderWay("run_1")).toBe(false);
  });
});

describe("lease keeper state machine", () => {
  it("aborts with cancel_requested when renewal flags cancellation and stops renewing once stopped", async () => {
    const onAbort = vi.fn<(reason: string) => void>();
    const renewLease = vi.fn(() =>
      Effect.succeed({ ok: true as const, renewed: true, cancelRequested: true, leaseTtlSec: 60, leaseExpiresAt: null }),
    );
    const keeper = makeLeaseKeeper({
      runId: "run_1",
      attempt: 1,
      leaseRenewIntervalMs: 30_000,
      client: { renewLease },
      runPromise: (eff) => Effect.runPromise(eff),
      onAbort,
    });

    expect(keeper.isActive()).toBe(false);
    keeper.start(Date.now(), 60);
    expect(keeper.isActive()).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(onAbort).toHaveBeenCalledWith("cancel_requested");

    keeper.stop();
    expect(keeper.isActive()).toBe(false);
    keeper.start(Date.now(), 60);
    expect(keeper.isActive()).toBe(false);
  });

  it("aborts with lease_lost when renewal reports renewed=false", async () => {
    const onAbort = vi.fn<(reason: string) => void>();
    const renewLease = vi.fn(() =>
      Effect.succeed({ ok: true as const, renewed: false, cancelRequested: false, leaseTtlSec: 60, leaseExpiresAt: null }),
    );
    const keeper = makeLeaseKeeper({
      runId: "run_2",
      attempt: 1,
      leaseRenewIntervalMs: 30_000,
      client: { renewLease },
      runPromise: (eff) => Effect.runPromise(eff),
      onAbort,
    });
    keeper.start(Date.now(), 60);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(onAbort).toHaveBeenCalledWith("lease_lost");
    keeper.stop();
  });
});
