/** The worker itself: it registers, claims runs, keeps their leases, and reports how they went. */
import {
  abortedAttemptReport,
  type AttemptAbortReason,
  SHUTDOWN_SIGNATURE,
  shutdownBudget,
  type WorkerQueue,
  workerQueueText,
} from "@factorify/application/control-plane/worker";
import type { runWorkflow, WorkflowRegistry } from "@factorify/sdk/engine";
import { Deferred, Effect, Option, Schema } from "effect";
import { type ClaimedRun, type ControlPlaneClient, isTransient, outcomeRetries, patiently, type WorkerClientError } from "./client";
import { makeMachineAwake } from "./machine-awake";
import { openMachineShare } from "./machine-share";
import { createWorkerOAuthManager } from "./oauth-driver";
import { makeOwedSpendStore, type OwedSpendStore } from "./owed-spend";
import { makeQueueKeeper, type QueueKeeper } from "./queue-keeper";
import type { ExecutionOutcome, WorkerRuntimeConfig } from "./runtime-config";
import { makeHostLoadReader } from "./telemetry";
import { makeFolderMaintainer } from "./worker-folders";
import { makeLeaseKeeper, makeWorkerLifecycle, type WorkerLifecycle } from "./worker-lifecycle";
import { runWorkflowAttempt } from "./workflow-run";

/** How long a run may keep the next claim waiting for its first step to take room. */
const PLACING_TIMEOUT_MS = 1_000;

/** What it takes to give back a run, from a claim's answer that cannot be read as a whole. */
const GivenRun = Schema.Struct({ id: Schema.String, attempts: Schema.Number, current_stage: Schema.String });
const decodeGiven = Schema.decodeUnknownOption(Schema.Struct({ job: GivenRun }));

export interface WorkerLoopOptions {
  readonly client: ControlPlaneClient;
  /** Tell the control plane who this worker is, and what it offers at that moment. */
  readonly register: Effect.Effect<ReadonlyArray<string> | void, WorkerClientError>;
  readonly controlPlaneUrl: string;
  readonly workerId: string;
  readonly hostSlug: string;
  /** What this worker can do, and how much of each at once. */
  readonly queues: ReadonlyArray<WorkerQueue>;
  /** What else it can do, without a limit of its own. */
  readonly capabilities: ReadonlyArray<string>;
  /** The queues for one agent that it cannot ask now. */
  readonly missing?: ReadonlyArray<string>;
  /** The typed workflows it can carry out. */
  readonly workflows: WorkflowRegistry;
  /** Runs one attempt of a workflow: the SDK's engine, unless a test gives another. */
  readonly runWorkflow: typeof runWorkflow;
  readonly pollIntervalMs: number;
  readonly heartbeatIntervalMs: number;
  readonly runtime: WorkerRuntimeConfig;
  /** How long stop() lets in-flight jobs finish before aborting them (at most what shutdownBudget allows). */
  readonly shutdownGraceMs?: number | undefined;
  /** How often a held lease is renewed (default 30 s); never less often than a third of the granted TTL. */
  readonly leaseRenewIntervalMs?: number | undefined;
  /** How often it asks which of its run folders may go (default 5 minutes). */
  readonly tidyIntervalMs?: number | undefined;
  /** First completion retry delay; it doubles for 6 retries, about 63 s at the 1 s default. */
  readonly completeRetryBaseMs?: number;
}

const isNameTaken = ({ status }: WorkerClientError): boolean => status === 409;

/**
 * Register, and wait for the name when another process has it. A process that crashed is not heard of
 * again and loses the name after a while; one that is heard of again is there, so this one gives up.
 */
const takeName = ({ client, register, heartbeatIntervalMs }: Pick<WorkerLoopOptions, "client" | "register" | "heartbeatIntervalMs">) =>
  Effect.asVoid(register).pipe(
    Effect.catchIf(isNameTaken, (refusal) =>
      Effect.gen(function* () {
        const heard = yield* client.lastHeard();
        yield* Effect.logWarning(`${refusal.message}. Waiting to see whether it is still there`);
        for (;;) {
          yield* Effect.sleep(heartbeatIntervalMs / 3);
          const again = yield* client.lastHeard();
          if (again !== undefined && again !== heard) return yield* refusal;
          const taken = yield* Effect.asVoid(register).pipe(Effect.as(false), Effect.catchIf(isNameTaken, () => Effect.succeed(true)));
          if (!taken) return;
        }
      }),
    ),
  );

/** Register on boot with bounded patience, logging unreachability at most once. */
const registerOnBoot = (opts: WorkerLoopOptions) =>
  Effect.suspend(() => {
    let toldUnreachable = false;
    return patiently(
      takeName(opts).pipe(
        Effect.tapError((error) => {
          if (toldUnreachable || error.undecodable || !isTransient(error)) return Effect.void;
          toldUnreachable = true;
          return Effect.logWarning(`${opts.controlPlaneUrl} does not answer yet (${error.message}); trying for about two minutes`);
        }),
      ),
      { times: 33, whenUnreadable: "fail" },
    );
  });

/** Periodic heartbeat sender with single-flight protection and HTTP 404 re-registration. */
const makeHeartbeatSender = (opts: WorkerLoopOptions, lifecycle: WorkerLifecycle, queues: QueueKeeper) => {
  const readHostLoad = makeHostLoadReader();
  const state = { running: false, toldNameTaken: false };
  const registerAgain = opts.register.pipe(
    Effect.tapError((error) => {
      if (state.toldNameTaken || !isNameTaken(error)) return Effect.void;
      state.toldNameTaken = true;
      return Effect.logWarning(`This worker takes no more runs: ${error.message}`);
    }),
  );

  return (): Effect.Effect<void> => {
    if (state.running) return Effect.void;
    state.running = true;
    return readHostLoad.pipe(
      Effect.flatMap((load) => {
        queues.look(load);
        const unready = opts.workflows.unready();
        return opts.client.heartbeat({
          inFlight: lifecycle.inFlight(),
          cwnd: queues.limit(),
          ramFreeGb: load.ramFreeGb,
          swapUsedMb: load.swapUsedMb,
          diskFreeGb: load.diskFreeGb,
          load: {
            queues: queues.report(),
            cpuBusy: load.cpuBusy,
            gpuBusy: load.gpuBusy,
            gpuMemoryFull: load.gpuMemoryFull,
            gpuMemoryTotalGb: load.gpuMemoryTotalGb,
            ...(Object.keys(unready).length > 0 ? { unready } : {}),
          },
        });
      }),
      // Only auto-re-register on HTTP 404 (never un-drain a worker on transient 5xx), and not when draining.
      Effect.catch((err) => (err.status === 404 && !lifecycle.isDraining() ? registerAgain : Effect.void)),
      Effect.ensuring(Effect.sync(() => { state.running = false; })),
      Effect.ignore,
    );
  };
};

interface AttemptExecutionContext {
  readonly opts: WorkerLoopOptions;
  readonly lifecycle: WorkerLifecycle;
  readonly queues: QueueKeeper;
  readonly owedSpend: OwedSpendStore;
  readonly deregistered: Deferred.Deferred<void>;
  readonly runPromise: (effect: Effect.Effect<void>) => Promise<void>;
  readonly completeWithRetry: (payload: Parameters<ControlPlaneClient["complete"]>[0]) => Effect.Effect<boolean>;
  readonly retire: (error: WorkerClientError) => Effect.Effect<void>;
  readonly onSlotPlaced: () => void;
}

interface ClaimedAttempt {
  readonly job: ClaimedRun;
  readonly askedAt: number;
  readonly leaseTtlSec: number | undefined;
  readonly spendLimits: Parameters<typeof runWorkflowAttempt>[0]["spendLimits"];
  readonly hungAfterSec: number | undefined;
  readonly over: Deferred.Deferred<void>;
}

/** Execute one claimed attempt, keep its lease renewed, and report its outcome or owed spend. */
const executeClaimedAttempt = (ctx: AttemptExecutionContext, claimed: ClaimedAttempt) =>
  Effect.gen(function* () {
    const { opts, lifecycle, queues, owedSpend, deregistered, completeWithRetry, retire } = ctx;
    const { job, askedAt, leaseTtlSec, spendLimits, hungAfterSec, over } = claimed;
    const abortCtrl = new AbortController();
    const aborted: { reason: AttemptAbortReason | undefined } = { reason: undefined };
    const abortAttempt = (reason: AttemptAbortReason) => {
      aborted.reason ??= reason;
      abortCtrl.abort();
    };
    const older = lifecycle.registerAttempt(job.id, { abort: abortAttempt, over });
    const lease = makeLeaseKeeper({
      runId: job.id,
      attempt: job.attempts,
      leaseRenewIntervalMs: opts.leaseRenewIntervalMs ?? 30_000,
      client: opts.client,
      runPromise: ctx.runPromise,
      onAbort: abortAttempt,
    });
    lease.start(askedAt, leaseTtlSec);

    const placingTimer = setTimeout(ctx.onSlotPlaced, PLACING_TIMEOUT_MS);
    const onPlaced = () => {
      clearTimeout(placingTimer);
      ctx.onSlotPlaced();
    };

    const run = Effect.gen(function* () {
      if (older !== undefined) yield* Deferred.await(older.over);
      const result = yield* runWorkflowAttempt({
        run: job,
        registry: opts.workflows,
        runWorkflow: opts.runWorkflow,
        client: opts.client,
        runtime: opts.runtime,
        queues,
        signal: abortCtrl.signal,
        spendLimits,
        hungAfterSec,
        owedSpend,
        retryBaseMs: opts.completeRetryBaseMs ?? 1000,
        onPlaced,
      });

      aborted.reason ??= result.ended;
      if (result.unreadable) yield* retire(result.unreadable);

      const attempt = { runId: job.id, attempt: job.attempts };
      const tellUsed = owedSpend.tell([{ ...attempt, owed: result.used }], opts.client);
      const reportOwed = (reason: AttemptAbortReason, parts: ReadonlyArray<ExecutionOutcome>) =>
        Effect.forEach(
          parts.flatMap((part) => abortedAttemptReport(attempt, part, lifecycle.isAttemptReplaced(job.id, over) ? "shutdown" : reason) ?? []),
          completeWithRetry,
        ).pipe(Effect.flatMap((heard) => (heard.every(Boolean) ? tellUsed : Effect.void)));

      if (aborted.reason !== undefined) {
        const { reason } = aborted;
        if (reason !== "cancel_requested") lease.stop();
        const parts = [...(result.outcome ? [result.outcome] : []), ...result.owed];
        if (!parts.some((part) => abortedAttemptReport(attempt, part, reason) !== undefined)) {
          if (reason !== "shutdown") yield* tellUsed;
          return;
        }
        if (reason === "shutdown") {
          lifecycle.trackAwaitingDeregister(1);
          yield* Deferred.await(deregistered).pipe(Effect.ensuring(Effect.sync(() => lifecycle.trackAwaitingDeregister(-1))));
        }
        yield* reportOwed(reason, parts).pipe(Effect.ensuring(Effect.sync(lease.stop)));
        return;
      }

      if (result.outcome === null) {
        lease.stop();
        yield* reportOwed("lease_lost", result.owed);
        return;
      }

      yield* completeWithRetry({ runId: job.id, attempt: job.attempts, ok: false, ...result.outcome }).pipe(Effect.ensuring(Effect.sync(lease.stop)));
      yield* reportOwed("lease_lost", result.owed);
    });

    yield* run.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          clearTimeout(placingTimer);
          lease.stop();
        }),
      ),
    );
  });

export const startWorker = (opts: WorkerLoopOptions) =>
  Effect.gen(function* () {
    const { client } = opts;
    const maxConcurrency = opts.queues.reduce((sum, { slots }) => sum + slots, 0);
    const lifecycle = makeWorkerLifecycle(maxConcurrency);
    const queues = makeQueueKeeper(opts.queues, {
      unlimited: opts.capabilities,
      missing: opts.missing ?? [],
      machine: openMachineShare({ onTrouble: (message) => void process.stdout.write(`Warning: ${message}\n`) }),
      onBackOff: (resource, from, to) => {
        process.stdout.write(`No room (${resource}): ${from} -> ${to} tasks at once\n`);
      },
    });
    const awake = makeMachineAwake();
    const deregistered = yield* Deferred.make<void>();
    const outdated = yield* Deferred.make<string>();

    yield* registerOnBoot(opts);
    yield* client
      .emitEvent({
        eventType: "worker_booted",
        payload: { hostSlug: opts.hostSlug, queues: opts.queues.map(workerQueueText).join(",") },
      })
      .pipe(Effect.ignore);

    const sendHeartbeat = makeHeartbeatSender(opts, lifecycle, queues);
    const owedSpend = makeOwedSpendStore(opts.controlPlaneUrl, opts.workerId);
    const owedBefore = owedSpend.kept();
    yield* sendHeartbeat();

    const services = yield* Effect.context<never>();
    const runPromise = Effect.runPromiseWith(services);
    const stopAside = new AbortController();
    const runAside = (work: Effect.Effect<void>) => void Effect.runForkWith(services)(work, { signal: stopAside.signal });
    const oauthManager = createWorkerOAuthManager(client, opts.workerId, runAside);
    runAside(owedSpend.tell(owedBefore, client));

    const heartbeatTimer = setInterval(() => void runPromise(sendHeartbeat()), opts.heartbeatIntervalMs);

    const completeWithRetry = (payload: Parameters<ControlPlaneClient["complete"]>[0]) =>
      patiently(client.complete(payload), outcomeRetries(opts.completeRetryBaseMs)).pipe(
        Effect.match({ onSuccess: () => true, onFailure: (error) => !isTransient(error) }),
      );

    const retire = ({ message }: WorkerClientError) =>
      Effect.suspend(() => {
        if (!lifecycle.beginDrain("outdated")) return Effect.void;
        queues.takeNoRuns();
        const why = `The control plane at ${opts.controlPlaneUrl} is newer than this worker, which cannot read its answers`;
        return Effect.logWarning(`${why}. It takes no more runs, and ends when those it has are done. Update this worker. (${message})`).pipe(
          Effect.andThen(client.drain(shutdownBudget(opts.shutdownGraceMs).drainTimeoutMs).pipe(Effect.ignore)),
          Effect.andThen(Deferred.succeed(outdated, `${why}. Update this worker`)),
        );
      });

    const giveBack = ({ id, attempts, current_stage }: typeof GivenRun.Type) =>
      completeWithRetry({
        runId: id,
        attempt: attempts,
        stageId: current_stage,
        ok: false,
        retryable: true,
        durationMs: 0,
        errorSignature: SHUTDOWN_SIGNATURE,
        errorMessage: "This worker takes no more runs",
      });

    const folderMaintainer = makeFolderMaintainer({
      controlPlaneUrl: opts.controlPlaneUrl,
      client,
      runtime: opts.runtime,
      tidyIntervalMs: opts.tidyIntervalMs,
      isDraining: lifecycle.isDraining,
      isRunInUse: lifecycle.hasUnderWay,
      runPromise,
      runAside,
    });
    const sweepTimer = yield* folderMaintainer.initialize;

    const pollOnce = (): Effect.Effect<void> => {
      if (lifecycle.isDraining()) return Effect.void;
      if (folderMaintainer.isDiskFull()) return Effect.sync(queues.takeNoRuns);
      if (lifecycle.inFlight() >= maxConcurrency) return Effect.sync(queues.takeNoRuns);
      const slot = lifecycle.beginClaim();
      if (slot === undefined) return Effect.void;

      const over = Deferred.makeUnsafe<void>();
      const state = { gotWork: false, placedTriggered: false };
      const onSlotPlaced = () => {
        if (state.placedTriggered) return;
        state.placedTriggered = true;
        slot.settleClaim();
        void runPromise(pollOnce());
      };

      return Effect.gen(function* () {
        let askedAt = 0;
        const claimed = yield* queues.claimWithRoom((available, noRoomFor) => {
          askedAt = Date.now();
          return client.claim({ available, ...(noRoomFor.length > 0 ? { noRoomFor } : {}) }).pipe(Effect.catch((error) => Effect.succeed({ job: null, error })));
        });
        if ("error" in claimed && claimed.error.answer !== undefined) {
          yield* retire(claimed.error);
          const given = decodeGiven(claimed.error.answer);
          if (Option.isSome(given)) yield* giveBack(given.value.job);
        }
        if (!claimed.job) return;
        if (lifecycle.isDraining()) {
          yield* giveBack(claimed.job);
          return;
        }
        state.gotWork = true;
        awake.hold();
        yield* executeClaimedAttempt(
          { opts, lifecycle, queues, owedSpend, deregistered, runPromise, completeWithRetry, retire, onSlotPlaced },
          { job: claimed.job, askedAt, leaseTtlSec: claimed.leaseTtlSec, spendLimits: claimed.spendLimits, hungAfterSec: claimed.hungAfterSec, over },
        );
      }).pipe(
        Effect.catchDefect((defect) => Effect.logError("A job step failed unexpectedly", String(defect))),
        Effect.ensuring(
          Effect.sync(() => {
            lifecycle.clearAttempt(over);
            Deferred.doneUnsafe(over, Effect.void);
            slot.releaseSlot();
            if (state.gotWork) awake.letGo();
            if (state.gotWork && !lifecycle.isDraining()) void runPromise(pollOnce());
          }),
        ),
      );
    };

    const pollTimer = setInterval(() => {
      if (!lifecycle.isDraining()) runAside(oauthManager.pollAndDrive());
      void runPromise(pollOnce());
    }, opts.pollIntervalMs);

    const untilAtMost = (count: () => number, deadlineMs: number) =>
      Effect.gen(function* () {
        while (lifecycle.inFlight() > count() && Date.now() < deadlineMs) yield* Effect.sleep("100 millis");
      });

    return {
      pollOnce,
      /** Answers why, once this worker has to end by itself and all its runs are done. */
      over: Effect.gen(function* () {
        const why = yield* Deferred.await(outdated);
        yield* untilAtMost(() => 0, Number.POSITIVE_INFINITY);
        yield* Effect.sleep(opts.heartbeatIntervalMs);
        return why;
      }),
      stop: () =>
        Effect.gen(function* () {
          lifecycle.beginDrain("stop");
          clearInterval(pollTimer);
          clearInterval(sweepTimer);
          stopAside.abort();
          oauthManager.stopAll();
          clearInterval(heartbeatTimer);
          queues.takeNoRuns();
          queues.beginNoStep();
          const budget = shutdownBudget(opts.shutdownGraceMs);
          yield* client.drain(budget.drainTimeoutMs).pipe(Effect.ignore);
          yield* untilAtMost(() => 0, Date.now() + budget.graceMs);
          lifecycle.abortAllAttempts("shutdown");
          const abortedUntil = Date.now() + budget.abortWaitMs;
          yield* untilAtMost(lifecycle.awaitingDeregister, abortedUntil);
          yield* client.deregister(budget.deregisterTimeoutMs).pipe(Effect.ignore);
          lifecycle.markDeregistered();
          yield* Deferred.succeed(deregistered, undefined);
          yield* untilAtMost(() => 0, abortedUntil);
        }),
    };
  });
