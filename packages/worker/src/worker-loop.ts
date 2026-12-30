/** The worker itself: it registers, claims runs, keeps their leases, and reports how they went. */
import { Deferred, Effect, Option, Schema } from "effect";
import { type ControlPlaneClient, isTransient, outcomeRetries, patiently, type WorkerClientError } from "./client";
import {
  abortedAttemptReport,
  type AttemptAbortReason,
  leaseRenewalAbort,
  nextRenewDelayMs,
  runFoldersOf,
  SHUTDOWN_SIGNATURE,
  shutdownBudget,
  type WorkerQueue,
  workerQueueText,
} from "@factorify/application/control-plane/worker";
import { DEFAULT_AGENT_WORKSPACE_ROOT } from "./agent-bridge";
import { createWorkerOAuthManager } from "./oauth-driver";
import type { ExecutionOutcome, WorkerRuntimeConfig } from "./runtime-config";
import { makeMachineAwake } from "./machine-awake";
import { openMachineShare } from "./machine-share";
import { clearRunFolders, freeGbOf, type RunFolderAdvice, runFoldersIn, sweepIdleFolders, UNADVISED } from "./run-folders";
import { oneAtATime, tidyFolders } from "./tidy-folders";
import { makeQueueKeeper } from "./queue-keeper";
import type { runWorkflow, WorkflowRegistry } from "@factorify/sdk/engine";
import { makeHostLoadReader } from "./telemetry";
import { makeOwedSpendStore } from "./owed-spend";
import { runWorkflowAttempt } from "./workflow-run";

/** How often the worker asks which of its run folders may go, unless it is told otherwise. */
const TIDY_EVERY_MS = 5 * 60_000;
/** The control plane is asked about so many folders at a time. */
const MOST_FOLDERS = 5000;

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
        while (true) {
          yield* Effect.sleep(heartbeatIntervalMs / 3);
          const again = yield* client.lastHeard();
          if (again !== undefined && again !== heard) return yield* refusal;
          const taken = yield* Effect.asVoid(register).pipe(Effect.as(false), Effect.catchIf(isNameTaken, () => Effect.succeed(true)));
          if (!taken) return;
        }
      }),
    ),
  );

export const startWorker = (opts: WorkerLoopOptions) =>
  Effect.gen(function* () {
    const { client, register } = opts;
    let draining = false;
    let inFlight = 0;
    let claiming = false;
    const maxConcurrency = opts.queues.reduce((sum, { slots }) => sum + slots, 0);
    const queues = makeQueueKeeper(opts.queues, {
      unlimited: opts.capabilities,
      missing: opts.missing ?? [],
      machine: openMachineShare({ onTrouble: (message) => void process.stdout.write(`Warning: ${message}\n`) }),
      onBackOff: (resource, from, to) => {
        process.stdout.write(`No room (${resource}): ${from} -> ${to} tasks at once\n`);
      },
    });
    const readHostLoad = makeHostLoadReader();
    const awake = makeMachineAwake();
    /** The attempts that have not been reported yet, by run. */
    const underWay = new Map<string, { readonly abort: (reason: AttemptAbortReason) => void; readonly over: Deferred.Deferred<void> }>();
    // A job stopped by shutdown still holds its lease, so it reports its spend once deregister
    // has released the lease (a failed completion before then would fail the run).
    const deregistered = yield* Deferred.make<void>();
    let awaitingDeregister = 0;
    let heartbeatRunning = false;

    let toldUnreachable = false;
    yield* patiently(
      takeName(opts).pipe(
        Effect.tapError((error) => {
          if (toldUnreachable || error.undecodable || !isTransient(error)) return Effect.void;
          toldUnreachable = true;
          return Effect.logWarning(`${opts.controlPlaneUrl} does not answer yet (${error.message}); trying for about two minutes`);
        }),
      ),
      { times: 33, whenUnreadable: "fail" },
    );
    yield* client
      .emitEvent({
        eventType: "worker_booted",
        payload: { hostSlug: opts.hostSlug, queues: opts.queues.map(workerQueueText).join(",") },
      })
      .pipe(Effect.ignore);

    let toldNameTaken = false;
    /** It was away for so long that its name was given to another process, or its registration was removed. */
    const registerAgain = register.pipe(
      Effect.tapError((error) => {
        if (toldNameTaken || !isNameTaken(error)) return Effect.void;
        toldNameTaken = true;
        return Effect.logWarning(`This worker takes no more runs: ${error.message}`);
      }),
    );

    const sendHeartbeat = () => {
      if (heartbeatRunning) return Effect.void;
      heartbeatRunning = true;
      return readHostLoad.pipe(
        Effect.flatMap((load) => {
          queues.look(load);
          const unready = opts.workflows.unready();
          return client.heartbeat({
            inFlight,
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
        // Only auto-re-register on HTTP 404 (never un-drain a worker on transient 5xx!), and not when it is
        // this worker that has just deregistered.
        Effect.catch((err) => (err.status === 404 && !draining ? registerAgain : Effect.void)),
        Effect.ensuring(Effect.sync(() => { heartbeatRunning = false; })),
        Effect.ignore,
      );
    };

    const runFolders = runFoldersOf(DEFAULT_AGENT_WORKSPACE_ROOT, opts.controlPlaneUrl);
    /** What the control plane last said of the folders there and of the free disk to keep. */
    let folders: RunFolderAdvice = UNADVISED;
    let saidDiskIsFull = false;
    const tidyEveryMs = opts.tidyIntervalMs ?? TIDY_EVERY_MS;

    const owedSpend = makeOwedSpendStore(opts.controlPlaneUrl, opts.workerId);
    // Read before the first claim, so that it holds nothing of this life's own runs.
    const owedBefore = owedSpend.kept();

    yield* sendHeartbeat();
    const services = yield* Effect.context<never>();
    const runPromise = Effect.runPromiseWith(services);
    const stopAside = new AbortController();
    /** Work beside the runs, which ends as soon as the worker stops. */
    const runAside = (work: Effect.Effect<void>) => void Effect.runForkWith(services)(work, { signal: stopAside.signal });
    const oauthManager = createWorkerOAuthManager(client, opts.workerId, runAside);
    runAside(owedSpend.tell(owedBefore, client));

    const heartbeatTimer = setInterval(() => {
      void runPromise(sendHeartbeat());
    }, opts.heartbeatIntervalMs);

    // Retry complete() with bounded exponential backoff, only while the failure is retryable.
    // Answers whether the control plane has heard it.
    const completeWithRetry = (payload: Parameters<ControlPlaneClient["complete"]>[0]) =>
      patiently(client.complete(payload), outcomeRetries(opts.completeRetryBaseMs)).pipe(
        // Refused for good, or out of reach for too long: the lease runs out and the control plane decides.
        Effect.match({ onSuccess: () => true, onFailure: (error) => !isTransient(error) }),
      );

    const outdated = yield* Deferred.make<string>();
    /** The control plane gave an answer that this worker cannot read, so it takes no more runs. It is told once. */
    const retire = ({ message }: WorkerClientError) =>
      Effect.suspend(() => {
        if (draining) return Effect.void;
        draining = true;
        queues.takeNoRuns();
        const why = `The control plane at ${opts.controlPlaneUrl} is newer than this worker, which cannot read its answers`;
        return Effect.logWarning(`${why}. It takes no more runs, and ends when those it has are done. Update this worker. (${message})`).pipe(
          Effect.andThen(client.drain(shutdownBudget(opts.shutdownGraceMs).drainTimeoutMs).pipe(Effect.ignore)),
          Effect.andThen(Deferred.succeed(outdated, `${why}. Update this worker`)),
        );
      });
    /** Give back at once a run that was not started, without using up one of its tries. */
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

    // The folders of runs go as the control plane advises, so the disk cannot fill up: it knows which runs are over or
    // wait, and that what they published is kept. A folder that nothing has touched for long goes whatever its run, and
    // so does that of a control plane whose worker has gone from this machine, with all its runs.
    const askAboutFolders = Effect.gen(function* () {
      const found = { runIds: runFoldersIn(runFolders).slice(0, MOST_FOLDERS), freeGb: freeGbOf(runFolders) };
      // A control plane from before it could say leaves the lists empty, and so does one that does not answer.
      folders = yield* client.runFolders(found).pipe(
        Effect.map(({ tidy = [], ...advice }) => ({ ...advice, tidy })),
        Effect.catch(() => Effect.succeed({ ...folders, remove: [], toMakeRoom: [] })),
      );
    });
    const clearFolders = Effect.gen(function* () {
      const cleared = yield* clearRunFolders({ root: runFolders, advice: folders, inUse: (runId) => underWay.has(runId), freeGb: () => freeGbOf(runFolders) });
      const idle = sweepIdleFolders({ own: runFolders, shared: DEFAULT_AGENT_WORKSPACE_ROOT, idleDays: folders.idleDays, now: Date.now() });
      if (cleared.length + idle.length > 0) yield* Effect.log(`Removed ${cleared.length + idle.length} run folders, and ${Math.round(freeGbOf(runFolders))} GB are free`);
    });
    // The other folders that config.toml names go by a pass of their own, which may take hours where folders are
    // kept in the bucket first: it never holds up the folders of runs, and is never begun beside itself.
    let saidOfTidying: ReadonlySet<string> = new Set();
    const tidyNamedFolders = Effect.gen(function* () {
      const { removed, archived, warnings } = yield* tidyFolders({
        rules: folders.tidy,
        r2: opts.runtime.r2,
        apart: opts.runtime.artifactsRoot === undefined ? [] : [opts.runtime.artifactsRoot],
      });
      // The same is found every few minutes, and said once: again only when it had gone away meanwhile.
      for (const warning of warnings.filter((one) => !saidOfTidying.has(one))) yield* Effect.logWarning(warning);
      saidOfTidying = new Set(warnings);
      if (removed.length === 0) return;
      const gb = Math.round((removed.reduce((sum, { bytes }) => sum + bytes, 0) / 1024 ** 3) * 10) / 10;
      yield* Effect.log(`Tidied ${removed.length} ${removed.length === 1 ? "thing" : "things"} (${gb} GB) out of the folders that config.toml names${archived.length > 0 ? `, ${archived.length} of them kept in the bucket first` : ""}`);
    }).pipe(Effect.catchDefect((defect) => Effect.logWarning("Could not tidy the folders that config.toml names", String(defect))));
    const startTidying = oneAtATime(runAside);
    const tidyTheRest = Effect.sync(() => {
      if (!draining && folders.tidy.length > 0) startTidying(tidyNamedFolders);
    });

    const startClearing = oneAtATime((work) => void runPromise(work));
    let tidiedAt = Date.now();
    const tidyNow = (work: Effect.Effect<void> = Effect.andThen(askAboutFolders, clearFolders)) => {
      const clearing = work.pipe(
        Effect.andThen(tidyTheRest),
        Effect.catchDefect((defect) => Effect.logWarning("Could not clear run folders", String(defect))),
      );
      if (startClearing(clearing)) tidiedAt = Date.now();
    };
    // Asked before the first claim, so that a worker which starts on a full disk takes no run.
    yield* askAboutFolders;
    tidyNow(clearFolders);
    const sweepTimer = setInterval(() => tidyNow(), tidyEveryMs);

    /** Whether the disk has less free than the worker has to keep. It then makes room at once, and says so when that changes. */
    const isDiskFull = (): boolean => {
      const free = freeGbOf(runFolders);
      const full = folders.minFreeGb > 0 && free < folders.minFreeGb;
      if (full !== saidDiskIsFull) {
        saidDiskIsFull = full;
        process.stdout.write(
          full
            ? `Warning: ${Math.round(free)} GB are free on this disk, fewer than the ${folders.minFreeGb} it has to keep ([storage] worker_min_free_gb). This worker takes no new runs until there is room\n`
            : `There is room on this disk again (${Math.round(free)} GB free): this worker takes runs\n`,
        );
      }
      // Sooner than usual, since runs wait for the room.
      if (full && Date.now() - tidiedAt >= tidyEveryMs / 5) tidyNow();
      return full;
    };

    const pollOnce = (): Effect.Effect<void> => {
      // One claim at a time: the next one asks with the room this one leaves.
      if (draining || claiming) return Effect.void;
      if (isDiskFull()) return Effect.sync(queues.takeNoRuns);
      if (inFlight >= maxConcurrency) return Effect.sync(queues.takeNoRuns);
      claiming = true;
      // Counted before the claim, so stop() waits for a job whose claim is still being answered.
      inFlight += 1;
      // Only once: later, `claiming` may be about another claim.
      let settled = false;
      const claimSettled = () => {
        if (!settled) claiming = false;
        settled = true;
      };
      // The lease is renewed from claim until completion settles, so a slow or briefly
      // unreachable control plane cannot let it expire while a finished job is being reported.
      let renewTimer: ReturnType<typeof setTimeout> | undefined;
      let expiryTimer: ReturnType<typeof setTimeout> | undefined;
      let renewing = false;
      const stopRenewing = () => {
        renewing = false;
        clearTimeout(renewTimer);
        clearTimeout(expiryTimer);
      };
      let gotWork = false;
      let placingTimer: ReturnType<typeof setTimeout> | undefined;
      const over = Deferred.makeUnsafe<void>();
      return Effect.gen(function* () {
        // The run itself holds no room: its steps take their own.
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
        // A claim answered after the worker stopped taking runs starts nothing.
        if (draining) {
          yield* giveBack(claimed.job);
          return;
        }
        gotWork = true;
        awake.hold();

        const job = claimed.job;
        const abortCtrl = new AbortController();
        const aborted: { reason: AttemptAbortReason | undefined } = { reason: undefined };
        const abortAttempt = (reason: AttemptAbortReason) => {
          aborted.reason ??= reason;
          abortCtrl.abort();
        };
        // An older database that was put back under this worker hands out a run that it still works on, and even the
        // attempt's number again. The lease does not tell the two apart then.
        const older = underWay.get(job.id);
        older?.abort("lease_lost");
        underWay.set(job.id, { abort: abortAttempt, over });
        const isReplaced = () => underWay.get(job.id)?.over !== over;

        // The claim is the first grant, and each renewal answered is another.
        let grantedTtlSec: number | undefined;
        const isGranted = (askedAt: number, ttlSec: number | undefined) => {
          grantedTtlSec = ttlSec ?? grantedTtlSec;
          if (!renewing || grantedTtlSec === undefined) return;
          // A lease that has run out cannot be renewed: another worker may have the run by then.
          clearTimeout(expiryTimer);
          expiryTimer = setTimeout(() => abortAttempt("lease_lost"), Math.max(0, askedAt + grantedTtlSec * 1000 - Date.now()));
        };
        const renewLease = (): void => {
          const askedAt = Date.now();
          void runPromise(
            client.renewLease(job.id, job.attempts).pipe(
              Effect.tap((r) =>
                Effect.sync(() => {
                  const abortReason = leaseRenewalAbort(r);
                  if (abortReason === undefined) isGranted(askedAt, r.leaseTtlSec);
                  else abortAttempt(abortReason);
                }),
              ),
              Effect.ignore,
              Effect.ensuring(
                Effect.sync(() => {
                  if (renewing) renewTimer = setTimeout(renewLease, nextRenewDelayMs(opts.leaseRenewIntervalMs ?? 30_000, grantedTtlSec));
                }),
              ),
            ),
          );
        };
        renewing = true;
        isGranted(askedAt, claimed.leaseTtlSec);
        renewLease();

        const onPlaced = () => {
          clearTimeout(placingTimer);
          if (settled) return;
          claimSettled();
          void runPromise(pollOnce());
        };
        placingTimer = setTimeout(onPlaced, PLACING_TIMEOUT_MS);
        if (older) yield* Deferred.await(older.over);
        const { outcome, owed, used, ended, unreadable } = yield* runWorkflowAttempt({
          run: job,
          registry: opts.workflows,
          runWorkflow: opts.runWorkflow,
          client,
          runtime: opts.runtime,
          queues,
          signal: abortCtrl.signal,
          spendLimits: claimed.spendLimits,
          hungAfterSec: claimed.hungAfterSec,
          owedSpend,
          retryBaseMs: opts.completeRetryBaseMs ?? 1000,
          onPlaced,
        });

        aborted.reason ??= ended;
        if (unreadable) yield* retire(unreadable);

        // What each part of the attempt still owes, by why the attempt is over.
        const attempt = { runId: job.id, attempt: job.attempts };
        const tellUsed = owedSpend.tell([{ ...attempt, owed: used }], client);
        const reportOwed = (reason: AttemptAbortReason, parts: ReadonlyArray<ExecutionOutcome>) =>
          Effect.forEach(
            // The report of a replaced attempt may be taken for one of the new attempt, which then stops. As from a worker
            // that stops, it sends the run back to its queue at once and uses up no try.
            parts.flatMap((part) => abortedAttemptReport(attempt, part, isReplaced() ? "shutdown" : reason) ?? []),
            completeWithRetry,
          ).pipe(
            // What it has not heard is told when this worker next starts.
            Effect.flatMap((heard) => (heard.every(Boolean) ? tellUsed : Effect.void)),
          );

        if (aborted.reason !== undefined) {
          const { reason } = aborted;
          // A cancelled attempt still holds its lease: keep it until the cancellation is reported.
          if (reason !== "cancel_requested") stopRenewing();
          const parts = [...(outcome ? [outcome] : []), ...owed];
          if (!parts.some((part) => abortedAttemptReport(attempt, part, reason) !== undefined)) {
            // A worker that stops tells it when it next starts.
            if (reason !== "shutdown") yield* tellUsed;
            return;
          }
          if (reason === "shutdown") {
            awaitingDeregister += 1;
            yield* Deferred.await(deregistered).pipe(Effect.ensuring(Effect.sync(() => { awaitingDeregister -= 1; })));
          }
          // Once the lease has moved on the control plane answers conflict: final, and its spend recorded once.
          yield* reportOwed(reason, parts).pipe(Effect.ensuring(Effect.sync(stopRenewing)));
          return;
        }

        // The control plane has let go of the run or ended it: only what a stopped step spent is left to report.
        if (outcome === null) {
          stopRenewing();
          yield* reportOwed("lease_lost", owed);
          return;
        }

        yield* completeWithRetry({ runId: job.id, attempt: job.attempts, ok: false, ...outcome }).pipe(Effect.ensuring(Effect.sync(stopRenewing)));
        yield* reportOwed("lease_lost", owed);
      }).pipe(
        // Whatever breaks outside the workflow is logged: it must never end the worker.
        Effect.catchDefect((defect) => Effect.logError("A job step failed unexpectedly", String(defect))),
        Effect.ensuring(
          Effect.sync(() => {
            for (const [runId, each] of underWay) if (each.over === over) underWay.delete(runId);
            Deferred.doneUnsafe(over, Effect.void);
            stopRenewing();
            clearTimeout(placingTimer);
            claimSettled();
            if (gotWork) awake.letGo();
            inFlight = Math.max(0, inFlight - 1);
            // The slot this job leaves goes to the next one at once rather than at the next poll.
            if (gotWork && !draining) void runPromise(pollOnce());
          }),
        ),
      );
    };

    const pollTimer = setInterval(() => {
      if (!draining) runAside(oauthManager.pollAndDrive());
      void runPromise(pollOnce());
    }, opts.pollIntervalMs);

    /** Wait until no more than this many jobs are in flight, or the time is up. */
    const untilAtMost = (count: () => number, deadlineMs: number) =>
      Effect.gen(function* () {
        while (inFlight > count() && Date.now() < deadlineMs) yield* Effect.sleep("100 millis");
      });

    return {
      pollOnce,
      /** Answers why, once this worker has to end by itself and all its runs are done. */
      over: Effect.gen(function* () {
        const why = yield* Deferred.await(outdated);
        yield* untilAtMost(() => 0, Number.POSITIVE_INFINITY);
        // A service manager that starts it again at once would else have it claim run after run.
        yield* Effect.sleep(opts.heartbeatIntervalMs);
        return why;
      }),
      stop: () =>
        Effect.gen(function* () {
          draining = true;
          clearInterval(pollTimer);
          clearInterval(sweepTimer);
          stopAside.abort();
          oauthManager.stopAll();
          clearInterval(heartbeatTimer);
          queues.takeNoRuns();
          queues.beginNoStep();
          // Every step is bounded so the whole stop fits the service manager's stop timeout.
          const budget = shutdownBudget(opts.shutdownGraceMs);
          yield* client.drain(budget.drainTimeoutMs).pipe(Effect.ignore);
          yield* untilAtMost(() => 0, Date.now() + budget.graceMs);
          for (const { abort } of underWay.values()) abort("shutdown");
          // Let the aborted jobs end (their CLIs are killed, SIGKILL included) before the process
          // exits. A job holding spend to report waits for deregister, so it does not hold this up.
          const abortedUntil = Date.now() + budget.abortWaitMs;
          yield* untilAtMost(() => awaitingDeregister, abortedUntil);
          yield* client.deregister(budget.deregisterTimeoutMs).pipe(Effect.ignore);
          yield* Deferred.succeed(deregistered, undefined);
          yield* untilAtMost(() => 0, abortedUntil);
        }),
    };
  });
