/** The worker itself: it registers, claims runs, keeps their leases, and reports how they went. */
import { existsSync, rmSync } from "node:fs";
import { Deferred, Effect, Schedule } from "effect";
import { type ControlPlaneClient, makeControlPlaneClient } from "./client";
import {
  abortedAttemptReport,
  type AttemptAbortReason,
  isPlannedRun,
  isRetryableStatus,
  type Lane,
  leaseRenewalAbort,
  nextRenewDelayMs,
  pinnedWorkflow,
  shutdownBudget,
  summarizeProbedItems,
} from "@tx-agent-kit/application/control-plane/worker";
import { DEFAULT_AGENT_WORKSPACE_ROOT, tryExecutePendingAgentTurn } from "./agent-bridge";
import { createWorkerOAuthManager } from "./oauth-driver";
import { type ExecutionOutcome, executeClaimedRun, failRunOnDefect, type WorkerRuntimeConfig } from "./executors";
import { SCRATCH_MAX_AGE_MS, sweepStaleScratch } from "./scratch-sweep";
import { makeLaneKeeper } from "./lane-keeper";
import { runPlannedStages } from "./planned-run";
import { runWorkflow, type WorkflowRegistry } from "@tx-agent-kit/sdk/engine";
import { makeHostLoadReader } from "./telemetry";
import { type AttemptResult, runWorkflowAttempt } from "./workflow-run";

/** How long a workflow run may keep the next claim waiting for its first step to take its lanes. */
const PLACING_TIMEOUT_MS = 1_000;

const NO_WORKFLOWS: WorkflowRegistry = { keys: [], find: () => undefined };

export interface StudioWorkerOptions {
  readonly controlPlaneUrl: string;
  readonly bearerToken: string;
  readonly workerId: string;
  readonly hostSlug: string;
  readonly name: string;
  /** What this worker can do, and how much of each at once. */
  readonly lanes: ReadonlyArray<Lane>;
  /** What else it can do, without a limit of its own. */
  readonly capabilities?: ReadonlyArray<string>;
  /** The typed workflows it can carry out. */
  readonly workflows?: WorkflowRegistry;
  /** Runs one attempt of a workflow; the SDK's engine unless a test gives another. */
  readonly runWorkflow?: typeof runWorkflow;
  readonly pollIntervalMs: number;
  readonly heartbeatIntervalMs: number;
  readonly runtime: WorkerRuntimeConfig;
  /** False on a worker that cannot publish a run made without a stage plan (no R2). */
  readonly unplannedRuns?: boolean;
  /** How long stop() lets in-flight jobs finish before aborting them (at most what shutdownBudget allows). */
  readonly shutdownGraceMs?: number;
  /** How often a held lease is renewed (default 30 s); never less often than a third of the granted TTL. */
  readonly leaseRenewIntervalMs?: number;
  /** First completion retry delay; it doubles for 6 retries, about 63 s at the 1 s default. */
  readonly completeRetryBaseMs?: number;
}

export const startStudioWorker = (opts: StudioWorkerOptions) =>
  Effect.gen(function* () {
    const client = makeControlPlaneClient({
      baseUrl: opts.controlPlaneUrl,
      bearerToken: opts.bearerToken,
      workerId: opts.workerId,
    });

    const workflows = opts.workflows ?? NO_WORKFLOWS;
    const unlimited = opts.capabilities ?? [];
    let draining = false;
    let inFlight = 0;
    let claiming = false;
    const maxConcurrency = opts.lanes.reduce((sum, { max }) => sum + max, 0);
    const lanes = makeLaneKeeper(
      opts.lanes,
      ({ capability }, from, to) => {
        process.stdout.write(`Lane ${capability}: ${from} -> ${to}\n`);
      },
      unlimited,
    );
    const readHostLoad = makeHostLoadReader();
    const activeAborts = new Set<(reason: AttemptAbortReason) => void>();
    // A job stopped by shutdown still holds its lease, so it reports its spend once deregister
    // has released the lease (a failed completion before then would fail the run).
    const deregistered = yield* Deferred.make<void>();
    let awaitingDeregister = 0;
    let heartbeatRunning = false;

    const registerOnce = () =>
      client.register({
        hostSlug: opts.hostSlug,
        name: opts.name,
        capabilities: [...opts.lanes.map(({ capability }) => capability), ...unlimited],
        maxConcurrency,
        version: "1.0.0",
        ...(workflows.keys.length > 0 ? { workflows: workflows.keys } : {}),
      });

    let toldUnreachable = false;
    yield* registerOnce().pipe(
      Effect.tapError(({ status, message }) => {
        if (toldUnreachable || !isRetryableStatus(status)) return Effect.void;
        toldUnreachable = true;
        return Effect.logWarning(`${opts.controlPlaneUrl} does not answer yet (${message}); trying for about two minutes`);
      }),
      Effect.retry({ schedule: Schedule.exponential("500 millis"), times: 8, while: (err) => isRetryableStatus(err.status) }),
    );
    yield* client
      .emitEvent({
        eventType: "worker_booted",
        payload: { hostSlug: opts.hostSlug, lanes: opts.lanes.map(({ capability, max }) => `${capability}=${max}`).join(",") },
      })
      .pipe(Effect.ignore);

    const sendHeartbeat = () => {
      if (heartbeatRunning) return Effect.void;
      heartbeatRunning = true;
      const load = readHostLoad();
      lanes.adjust(load, Date.now());
      return client
        .heartbeat({
          inFlight,
          cwnd: lanes.totals().limit,
          ramFreeGb: load.ramFreeGb,
          swapUsedMb: load.swapUsedMb,
          diskFreeGb: load.diskFreeGb,
        })
        .pipe(
          // Only auto-re-register on HTTP 404 (never un-drain a worker on transient 5xx!)
          Effect.catch((err) => (err.status === 404 ? registerOnce() : Effect.void)),
          Effect.ensuring(Effect.sync(() => { heartbeatRunning = false; })),
          Effect.ignore,
        );
    };

    yield* sendHeartbeat();
    const services = yield* Effect.context<never>();
    const runPromise = Effect.runPromiseWith(services);
    const oauthManager = createWorkerOAuthManager(client, opts.workerId, (eff) => {
      void runPromise(eff);
    });
    void runPromise(oauthManager.reportStatuses());

    const heartbeatTimer = setInterval(() => {
      void runPromise(sendHeartbeat());
    }, opts.heartbeatIntervalMs);

    // Retry complete() with bounded exponential backoff, only while the failure is retryable.
    const completeWithRetry = (payload: Parameters<ControlPlaneClient["complete"]>[0]) =>
      client.complete(payload).pipe(
        Effect.retry({
          schedule: Schedule.exponential(`${opts.completeRetryBaseMs ?? 1000} millis`),
          times: 6,
          while: (err) => isRetryableStatus(err.status),
        }),
        Effect.as("ok" as const),
        Effect.catch((err) => Effect.succeed(isRetryableStatus(err.status) ? ("transient" as const) : ("terminal" as const))),
      );

    const pollOnce = (): Effect.Effect<void> => {
      // One claim at a time: the next one asks with the room this one leaves.
      if (draining || claiming || inFlight >= maxConcurrency) return Effect.void;
      claiming = true;
      // Counted before the claim, so stop() waits for a job whose claim is still being answered.
      inFlight += 1;
      // Only once: later, `claiming` may be about another claim.
      let settled = false;
      const claimSettled = () => {
        if (!settled) claiming = false;
        settled = true;
      };
      let releaseLane = (): void => undefined;
      // The lease is renewed from claim until completion settles, so a slow or briefly
      // unreachable control plane cannot let it expire while a finished job is being reported.
      let renewTimer: ReturnType<typeof setTimeout> | undefined;
      let renewing = false;
      const stopRenewing = () => {
        renewing = false;
        clearTimeout(renewTimer);
      };
      let gotWork = false;
      let placingTimer: ReturnType<typeof setTimeout> | undefined;
      return Effect.gen(function* () {
        // A run without a stage plan is made by the render path, so it needs a render slot. The steps
        // of a typed workflow take their own lanes.
        const claim = yield* lanes.take(
          (available) =>
            client
              .claim({ available, plannedOnly: opts.unplannedRuns === false || !available.includes("render") })
              .pipe(Effect.catch(() => Effect.succeed({ job: null, spendLimits: undefined }))),
          ({ job }) => (job && !isPlannedRun(job.manifest_json) && !pinnedWorkflow(job.manifest_json) ? ["render"] : []),
        );
        releaseLane = claim.release;
        const claimed = claim.given;
        // A claim answered after stop() began starts nothing; deregister releases its lease.
        if (!claimed.job || draining) return;
        gotWork = true;

        const job = claimed.job;
        const abortCtrl = new AbortController();
        const aborted: { reason: AttemptAbortReason | undefined } = { reason: undefined };
        const abortAttempt = (reason: AttemptAbortReason) => {
          aborted.reason ??= reason;
          abortCtrl.abort();
        };
        activeAborts.add(abortAttempt);
        const typed = pinnedWorkflow(job.manifest_json) !== undefined;
        const planned = !typed && isPlannedRun(job.manifest_json);
        // The control plane announces the steps of the others itself.
        if (!planned && !typed) {
          claimSettled();
          yield* client
            .emitEvent({
              eventType: "run_stage_started",
              runId: job.id,
              factoryId: job.factory_id,
              stageId: job.current_stage,
            })
            .pipe(Effect.ignore);
        }

        // The first renewal goes out at once so the next one is timed from the TTL actually granted.
        let grantedTtlSec: number | undefined;
        const renewLease = (): void => {
          void runPromise(
            client.renewLease(job.id, job.attempts).pipe(
              Effect.tap((r) =>
                Effect.sync(() => {
                  grantedTtlSec = r.leaseTtlSec ?? grantedTtlSec;
                  const abortReason = leaseRenewalAbort(r);
                  if (abortReason !== undefined) abortAttempt(abortReason);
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
        renewLease();

        const onPlaced = () => {
          clearTimeout(placingTimer);
          if (settled) return;
          claimSettled();
          void runPromise(pollOnce());
        };
        const { spendLimits } = claimed;
        const work: Effect.Effect<AttemptResult> = typed
          ? runWorkflowAttempt({
              run: job,
              registry: workflows,
              runWorkflow: opts.runWorkflow ?? runWorkflow,
              client,
              runtime: opts.runtime,
              lanes,
              signal: abortCtrl.signal,
              spendLimits,
              retryBaseMs: opts.completeRetryBaseMs ?? 1000,
              onPlaced,
            })
          : (planned
              ? runPlannedStages({
                  run: job,
                  client,
                  runtime: opts.runtime,
                  lanes,
                  signal: abortCtrl.signal,
                  spendLimits,
                  retryBaseMs: opts.completeRetryBaseMs ?? 1000,
                  onPlaced,
                })
              : tryExecutePendingAgentTurn(job, client, { signal: abortCtrl.signal, ...(spendLimits ? { spendLimits } : {}) }).pipe(
                  Effect.flatMap((agentOutcome) =>
                    agentOutcome
                      ? Effect.succeed(agentOutcome)
                      : executeClaimedRun(job, opts.runtime, {
                          signal: abortCtrl.signal,
                          deferWorkDirCleanup: true,
                          ...(spendLimits ? { spendLimits } : {}),
                        }),
                  ),
                )
            ).pipe(
              failRunOnDefect(job.current_stage),
              Effect.map((outcome) => ({ outcome, owed: [] })),
            );
        if (typed) placingTimer = setTimeout(onPlaced, PLACING_TIMEOUT_MS);
        const { outcome, owed, ended } = yield* work.pipe(
          Effect.ensuring(
            Effect.sync(() => {
              activeAborts.delete(abortAttempt);
            }),
          ),
        );

        aborted.reason ??= ended;

        // What each part of the attempt still owes, by why the attempt is over.
        const attempt = { runId: job.id, attempt: job.attempts };
        const reportOwed = (reason: AttemptAbortReason, parts: ReadonlyArray<ExecutionOutcome>) =>
          Effect.forEach(
            parts.flatMap((part) => abortedAttemptReport(attempt, part, reason) ?? []),
            completeWithRetry,
            { discard: true },
          );

        if (aborted.reason !== undefined) {
          const { reason } = aborted;
          // A cancelled attempt still holds its lease: keep it until the cancellation is reported.
          if (reason !== "cancel_requested") stopRenewing();
          if (outcome?.cleanupDir && existsSync(outcome.cleanupDir)) {
            rmSync(outcome.cleanupDir, { recursive: true, force: true });
          }
          const parts = [...(outcome ? [outcome] : []), ...owed];
          if (!parts.some((part) => abortedAttemptReport(attempt, part, reason) !== undefined)) return;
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

        if (outcome.ok && outcome.artifactUri?.startsWith("r2://")) {
          yield* client
            .emitEvent({
              eventType: "artifact_uploaded_r2",
              runId: job.id,
              factoryId: job.factory_id,
              stageId: outcome.stageId,
              payload: {
                bytes: outcome.artifactBytes ?? 0,
                sha256: outcome.artifactSha256 ?? "",
              },
            })
            .pipe(Effect.ignore);
        }

        // Report the outcome BEFORE enriching or deleting cleanupDir.
        const completeResult = yield* completeWithRetry({
            runId: job.id,
            attempt: job.attempts,
            stageId: outcome.stageId,
            ...(outcome.stageKind ? { stageKind: outcome.stageKind } : {}),
            ok: outcome.ok,
            durationMs: outcome.durationMs,
            ...(outcome.artifactUri ? { artifactUri: outcome.artifactUri } : {}),
            ...(outcome.artifactSha256 ? { artifactSha256: outcome.artifactSha256 } : {}),
            ...(outcome.artifactMimeType ? { artifactMimeType: outcome.artifactMimeType } : {}),
            ...(outcome.artifactBytes !== undefined ? { artifactBytes: outcome.artifactBytes } : {}),
            ...(outcome.costMillicents !== undefined ? { costMillicents: outcome.costMillicents } : {}),
            ...(outcome.providerId ? { providerId: outcome.providerId } : {}),
            ...(outcome.rubricScore0to100 !== undefined ? { rubricScore0to100: outcome.rubricScore0to100 } : {}),
            ...(outcome.blockerCount !== undefined ? { blockerCount: outcome.blockerCount } : {}),
            ...(outcome.errorSignature ? { errorSignature: outcome.errorSignature } : {}),
            ...(outcome.errorMessage ? { errorMessage: outcome.errorMessage } : {}),
            ...(outcome.retryable ? { retryable: true } : {}),
          }).pipe(Effect.ensuring(Effect.sync(stopRenewing)));
        yield* reportOwed("lease_lost", owed);

        // Only persist probe enrichment when complete() succeeded so lease-lost workers never overwrite a new lease-holder
        if (completeResult === "ok" && outcome.ok && outcome.probedItems && outcome.probedItems.length > 0) {
          const summary = summarizeProbedItems(outcome.probedItems);
          yield* client
            .upsertEnrichment(job.id, {
              enricherId: "core-media-probe",
              ...(outcome.artifactSha256 ? { artifactSha256: outcome.artifactSha256 } : {}),
              tags: [...summary.mediaKinds, ...summary.aspectRatios],
              itemsJson: JSON.stringify(outcome.probedItems),
              featuresJson: JSON.stringify(summary),
            })
            .pipe(Effect.ignore);
        }

        // Clean up scratch on an accepted or finally refused completion; preserve it on a transient failure
        if (completeResult !== "transient" && outcome.cleanupDir && existsSync(outcome.cleanupDir)) {
          rmSync(outcome.cleanupDir, { recursive: true, force: true });
          yield* client
            .emitEvent({
              eventType: "intermediate_evicted",
              runId: job.id,
              factoryId: job.factory_id,
              stageId: outcome.stageId,
            })
            .pipe(Effect.ignore);
        }
      }).pipe(
        // Backstop for errors after the outcome (scratch cleanup): log, never exit the worker.
        Effect.catchDefect((defect) => Effect.logError("Studio worker job step failed unexpectedly", String(defect))),
        Effect.ensuring(
          Effect.sync(() => {
            stopRenewing();
            clearTimeout(placingTimer);
            releaseLane();
            claimSettled();
            inFlight = Math.max(0, inFlight - 1);
            // The slot this job leaves goes to the next one at once rather than at the next poll.
            if (gotWork && !draining) void runPromise(pollOnce());
          }),
        ),
      );
    };

    const pollTimer = setInterval(() => {
      if (!draining) void runPromise(oauthManager.pollAndDrive());
      void runPromise(pollOnce());
    }, opts.pollIntervalMs);

    // Kept job folders (after a failed upload) and agent workspaces are removed once
    // nothing has touched them for a week, so the scratch disk cannot fill up.
    const sweepScratch = () =>
      runPromise(
        Effect.sync(() =>
          sweepStaleScratch([opts.runtime.scratchDir, DEFAULT_AGENT_WORKSPACE_ROOT], SCRATCH_MAX_AGE_MS, Date.now()),
        ).pipe(
          Effect.tap((removed) =>
            removed.length > 0 ? Effect.log(`Removed ${removed.length} stale scratch folders`) : Effect.void,
          ),
          Effect.catchDefect((defect) => Effect.logWarning("Scratch sweep failed", String(defect))),
        ),
      );
    void sweepScratch();
    const sweepTimer = setInterval(() => void sweepScratch(), 6 * 3600 * 1000);

    return {
      pollOnce,
      stop: () =>
        Effect.gen(function* () {
          draining = true;
          clearInterval(pollTimer);
          clearInterval(sweepTimer);
          oauthManager.stopAll();
          clearInterval(heartbeatTimer);
          // Every step is bounded so the whole stop fits the service manager's stop timeout.
          const budget = shutdownBudget(opts.shutdownGraceMs);
          yield* client.drain(budget.drainTimeoutMs).pipe(Effect.ignore);
          // Bounded graceful wait for in-flight jobs; abort stragglers before deregistering
          const graceUntil = Date.now() + budget.graceMs;
          while (inFlight > 0 && Date.now() < graceUntil) {
            yield* Effect.sleep("100 millis");
          }
          for (const abortAttempt of activeAborts) {
            abortAttempt("shutdown");
          }
          activeAborts.clear();
          // Let the aborted jobs end (their CLIs are killed, SIGKILL included) before the process
          // exits. A job holding spend to report waits for deregister, so it does not hold this up.
          const abortedUntil = Date.now() + budget.abortWaitMs;
          while (inFlight > awaitingDeregister && Date.now() < abortedUntil) {
            yield* Effect.sleep("100 millis");
          }
          yield* client.deregister(budget.deregisterTimeoutMs).pipe(Effect.ignore);
          yield* Deferred.succeed(deregistered, undefined);
          while (inFlight > 0 && Date.now() < abortedUntil) {
            yield* Effect.sleep("100 millis");
          }
        }),
    };
  });
