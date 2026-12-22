import { existsSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Deferred, Effect, Schedule } from "effect";
import { type ControlPlaneClient, makeControlPlaneClient } from "./client";
import {
  abortedAttemptReport,
  type AttemptAbortReason,
  isPlannedRun,
  isRetryableStatus,
  type Lane,
  lane,
  parseLanes,
  leaseRenewalAbort,
  nextRenewDelayMs,
  shutdownBudget,
  summarizeProbedItems,
} from "@tx-agent-kit/application/control-plane/worker";
import { DEFAULT_AGENT_WORKSPACE_ROOT, tryExecutePendingAgentTurn } from "./agent-bridge";
import { createWorkerOAuthManager } from "./oauth-driver";
import { executeClaimedRun, failRunOnDefect, type WorkerRuntimeConfig } from "./executors";
import { SCRATCH_MAX_AGE_MS, sweepStaleScratch } from "./scratch-sweep";
import { makeLaneKeeper } from "./lane-keeper";
import { type PlannedRunEnd, runPlannedStages } from "./planned-run";
import { makeHostLoadReader } from "./telemetry";

interface StudioWorkerOptions {
  readonly controlPlaneUrl: string;
  readonly bearerToken: string;
  readonly workerId: string;
  readonly hostSlug: string;
  readonly name: string;
  /** What this worker can do, and how much of each at once. */
  readonly lanes: ReadonlyArray<Lane>;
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

    let draining = false;
    let inFlight = 0;
    let claiming = false;
    const maxConcurrency = opts.lanes.reduce((sum, { max }) => sum + max, 0);
    const lanes = makeLaneKeeper(opts.lanes, ({ capability }, from, to) => {
      process.stdout.write(`Lane ${capability}: ${from} -> ${to}\n`);
    });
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
        capabilities: opts.lanes.map(({ capability }) => capability),
        maxConcurrency,
        version: "1.0.0",
      });

    yield* registerOnce().pipe(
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
      const claimSettled = () => {
        claiming = false;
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
      return Effect.gen(function* () {
        // A run without a stage plan is made by the render path, so it needs a render slot.
        const claim = yield* lanes.take(
          (available) =>
            client
              .claim({ available, plannedOnly: opts.unplannedRuns === false || !available.includes("render") })
              .pipe(Effect.catch(() => Effect.succeed({ job: null, spendLimits: undefined }))),
          ({ job }) => (job && !isPlannedRun(job.manifest_json) ? ["render"] : []),
        );
        releaseLane = claim.release;
        const claimed = claim.given;
        // A claim answered after stop() began starts nothing; deregister releases its lease.
        if (!claimed.job || draining) return;
        gotWork = true;

        const job = claimed.job;
        const abortCtrl = new AbortController();
        const aborted: { reason?: AttemptAbortReason } = {};
        const abortAttempt = (reason: AttemptAbortReason) => {
          aborted.reason ??= reason;
          abortCtrl.abort();
        };
        activeAborts.add(abortAttempt);
        const planned = isPlannedRun(job.manifest_json);
        // The control plane announces a planned run's stages itself.
        if (!planned) {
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

        const work: Effect.Effect<PlannedRunEnd> = planned
          ? runPlannedStages({
              run: job,
              client,
              runtime: opts.runtime,
              lanes,
              signal: abortCtrl.signal,
              spendLimits: claimed.spendLimits,
              retryBaseMs: opts.completeRetryBaseMs ?? 1000,
              onPlaced: () => {
                claimSettled();
                void runPromise(pollOnce());
              },
            })
          : tryExecutePendingAgentTurn(job, client, {
          signal: abortCtrl.signal,
          ...(claimed.spendLimits ? { spendLimits: claimed.spendLimits } : {}),
        }).pipe(
          Effect.flatMap((agentOutcome) =>
            agentOutcome
              ? Effect.succeed(agentOutcome)
              : executeClaimedRun(job, opts.runtime, {
                  signal: abortCtrl.signal,
                  deferWorkDirCleanup: true,
                  ...(claimed.spendLimits ? { spendLimits: claimed.spendLimits } : {}),
                }),
          ),
        );
        const outcome = yield* work.pipe(
          failRunOnDefect(job.current_stage),
          Effect.ensuring(
            Effect.sync(() => {
              activeAborts.delete(abortAttempt);
            }),
          ),
        );

        // The control plane has let go of the run or ended it: there is nothing left to report.
        if (outcome === null) return;

        if (aborted.reason !== undefined) {
          // A cancelled attempt still holds its lease: keep it until the cancellation is reported.
          if (aborted.reason !== "cancel_requested") stopRenewing();
          if (outcome.cleanupDir && existsSync(outcome.cleanupDir)) {
            rmSync(outcome.cleanupDir, { recursive: true, force: true });
          }
          const report = abortedAttemptReport({ runId: job.id, attempt: job.attempts }, outcome, aborted.reason);
          if (report === undefined) return;
          if (aborted.reason === "shutdown") {
            awaitingDeregister += 1;
            yield* Deferred.await(deregistered).pipe(Effect.ensuring(Effect.sync(() => { awaitingDeregister -= 1; })));
          }
          // Once the lease has moved on the control plane answers conflict: final, and its spend recorded once.
          yield* completeWithRetry(report).pipe(Effect.ensuring(Effect.sync(stopRenewing)));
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

/** R2 settings the worker needs to publish a run made without a stage plan; a worker missing one claims only planned runs. */
export const missingR2Settings = (env: Readonly<Record<string, string | undefined>>): ReadonlyArray<string> =>
  ["R2_ACCOUNT_ID", "R2_BUCKET", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"].filter((key) => !env[key]);

const WORKER_NUMBERS = [
  { key: "FACTORIFY_MAX_RENDER", field: "maxRenderConcurrency", min: 1 },
  { key: "FACTORIFY_POLL_MS", field: "pollIntervalMs", min: 250 },
  { key: "FACTORIFY_HEARTBEAT_MS", field: "heartbeatIntervalMs", min: 1000 },
] as const;

type WorkerNumbers = Record<(typeof WORKER_NUMBERS)[number]["field"], number>;

/**
 * Concurrency and intervals from the environment. Number("") is 0 and Number("3s") is NaN,
 * which would poll the control plane in a tight loop or never claim, so a blank value means
 * the default and anything else must be a whole number at or above its floor.
 */
export const workerNumbersFromEnv = (
  env: Readonly<Record<string, string | undefined>>,
): { readonly ok: true; readonly values: WorkerNumbers } | { readonly ok: false; readonly invalid: ReadonlyArray<string> } => {
  // Defaults, used when a variable is unset or blank.
  const values: WorkerNumbers = { maxRenderConcurrency: 3, pollIntervalMs: 3000, heartbeatIntervalMs: 15000 };
  const invalid: Array<string> = [];
  for (const spec of WORKER_NUMBERS) {
    const raw = env[spec.key]?.trim();
    if (!raw) continue;
    const n = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
    if (Number.isSafeInteger(n) && n >= spec.min) {
      values[spec.field] = n;
    } else {
      invalid.push(spec.key);
    }
  }
  return invalid.length > 0 ? { ok: false, invalid } : { ok: true, values };
};

const isMain = Boolean(
  process.argv[1] &&
    (resolve(process.argv[1]).endsWith("/apps/studio-worker/src/index.ts") ||
      resolve(process.argv[1]).endsWith("/studio-worker.mjs")),
);

/**
 * What the worker does at once, from FACTORIFY_LANES ("gpu=1,agent=4,render=3"). Without it: the
 * built-in capabilities, with FACTORIFY_MAX_RENDER renders.
 */
export const lanesFromEnv = (
  env: Readonly<Record<string, string | undefined>>,
  maxRenderConcurrency: number,
): ReturnType<typeof parseLanes> => {
  const text = env["FACTORIFY_LANES"]?.trim();
  return text
    ? parseLanes(text)
    : { ok: true, lanes: [lane("gpu:heavy", 1), lane("gpu:light", 2), lane("render", maxRenderConcurrency), lane("agent-bridge", 4)] };
};

const missingR2 = isMain ? missingR2Settings(process.env) : [];
const workerNumbers = workerNumbersFromEnv(isMain ? process.env : {});
const workerLanes = lanesFromEnv(isMain ? process.env : {}, workerNumbers.ok ? workerNumbers.values.maxRenderConcurrency : 1);
if (isMain && !workerNumbers.ok) {
  process.stderr.write(
    `Factorify Studio Worker not started: ${workerNumbers.invalid.join(", ")} must be a whole number (see the minimums in index.ts)\n`,
  );
  process.exitCode = 1;
} else if (isMain && !workerLanes.ok) {
  process.stderr.write(`Factorify Studio Worker not started: FACTORIFY_LANES: ${workerLanes.message}\n`);
  process.exitCode = 1;
} else if (isMain && workerNumbers.ok && workerLanes.ok) {
  if (missingR2.length > 0) {
    // A run without a stage plan can only be published to R2: claiming one would fail it and empty the queue.
    process.stderr.write(`Factorify Studio Worker claims only runs with a stage plan: missing ${missingR2.join(", ")}\n`);
  }
  const controlPlaneUrl = process.env.FACTORIFY_CONTROL_PLANE_URL ?? "http://127.0.0.1:4310";
  const bearerToken = process.env.FACTORIFY_WORKER_TOKEN ?? "";
  const workerId = process.env.FACTORIFY_WORKER_ID ?? `studio-${hostname().split(".")[0]}`;
  const hostSlug = process.env.FACTORIFY_HOST_SLUG ?? hostname();
  const name = process.env.FACTORIFY_WORKER_NAME ?? "Compute Worker";

  void Effect.runPromise(
    startStudioWorker({
      controlPlaneUrl,
      bearerToken,
      workerId,
      hostSlug,
      name,
      lanes: workerLanes.lanes,
      unplannedRuns: missingR2.length === 0,
      pollIntervalMs: workerNumbers.values.pollIntervalMs,
      heartbeatIntervalMs: workerNumbers.values.heartbeatIntervalMs,
      runtime: {
        ...(process.env.FACTORIFY_ARTIFACTS_ROOT ? { artifactsRoot: process.env.FACTORIFY_ARTIFACTS_ROOT } : {}),
        ...(process.env.ELEVENLABS_API_KEY ? { elevenLabsApiKey: process.env.ELEVENLABS_API_KEY } : {}),
        ...(process.env.R2_ACCOUNT_ID ? { r2AccountId: process.env.R2_ACCOUNT_ID } : {}),
        ...(process.env.R2_BUCKET ? { r2Bucket: process.env.R2_BUCKET } : {}),
        ...(process.env.R2_ACCESS_KEY_ID ? { r2AccessKeyId: process.env.R2_ACCESS_KEY_ID } : {}),
        ...(process.env.R2_SECRET_ACCESS_KEY ? { r2SecretAccessKey: process.env.R2_SECRET_ACCESS_KEY } : {}),
        remotionCacheDir: join(tmpdir(), "factorify-remotion-cache"),
        scratchDir: join(tmpdir(), "factorify-worker-jobs"),
      },
    }).pipe(
      Effect.tap((handle) =>
        Effect.sync(() => {
          const shutdown = () => {
            void Effect.runPromise(handle.stop()).finally(() => process.exit(0));
          };
          process.on("SIGTERM", shutdown);
          process.on("SIGINT", shutdown);
        }),
      ),
      Effect.tap(() =>
        Effect.log(`Factorify Studio Worker ${workerId} connected outbound to ${controlPlaneUrl}`),
      ),
    ),
  );
}
