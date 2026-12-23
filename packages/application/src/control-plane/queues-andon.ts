import { Effect, Option, type Schema } from "effect";
import { closeWaitingMessages } from "@domains/agents";
import { raiseAlert } from "@domains/audit";
import { recordArmTrial, resolveRunArm } from "@domains/bandit-arms";
import type { FactorifyConfig } from "@factorify/config";
import { hashRunConfig } from "@domains/factories";
import { clearQueueFailures, countQueueFailure, ensureIntakeQueue } from "@domains/queues";
import {
  appendFactoryEvent,
  attemptsUsed,
  attemptStartedAt,
  factoryRefusal,
  recordRunSpend,
  insertQueuedRootRun,
  CLEAR_RUN_LEASE,
  closeAttempt,
  closeRunScope,
  computeTopicHash,
  findCompletingRun,
  findRunInput,
  findTwin,
  twinRefusal,
  inputFinder,
  inputRefusal,
  isSafeRunId,
  leaseFence,
  makeFactoryEventEnvelope,
  pendingCancelRequest,
  currentAddress,
  recordStepOutput,
  reportedResult,
  rewardForPassing,
  nextNotBefore,
  SAFE_RUN_ID_RULE,
  sha256Hex,
  spawnChildRun,
  type SpawnedChildRun,
  transitionRun,
} from "@domains/factory-runs";
import { decodeJson, newId, parseJsonObject } from "@factorify/runtime";
import type { AlertNotifier, EventBus } from "./adapters";
import { announceChildSpawn, childSpawnContext } from "./child-spawn";
import type { Instrumentation } from "./instrumentation";
import type { SqliteDb } from "./db/sqlite";
import { adaptQueueLimit, overloadSignal } from "./queue-limit";
import { completionFailureKind, SHUTDOWN_SIGNATURE } from "./worker-runtime";
import { ControlPlaneError, type ChildWorkflowSpawnInput, type QueuePushBody, type WorkerCompleteInput } from "./schemas";

const MAX_BATCH_ITEMS = 500;

/** Splits CSV text into rows of fields: quoted fields may hold commas, doubled quotes and line breaks. */
const parseCsvRows = (csvText: string): ReadonlyArray<ReadonlyArray<string>> => {
  const rows: Array<Array<string>> = [];
  let row: Array<string> = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < csvText.length; i += 1) {
    const ch = csvText.charAt(i);
    if (quoted) {
      if (ch !== '"') field += ch;
      else if (csvText[i + 1] === '"') {
        field += '"';
        i += 1;
      } else quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && csvText[i + 1] === "\n") i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += ch;
  }
  row.push(field);
  rows.push(row);
  return rows
    .map((r) => r.map((c) => c.trim()))
    .filter((r) => r.some((c) => c.length > 0));
};

/**
 * Every data row becomes an item. The batch limit is enforced by pushBatch, so an oversized
 * CSV is refused with 400 instead of being silently cut short.
 */
export const parseCsvToItems = (
  csvText: string,
): ReadonlyArray<{ readonly title: string; readonly payloadJson: string }> => {
  const [headers, ...dataRows] = parseCsvRows(csvText);
  if (headers === undefined) return [];
  const out: Array<{ readonly title: string; readonly payloadJson: string }> = [];
  for (const [index, cols] of dataRows.entries()) {
    // A Map, not an object: a header named "__proto__" or "constructor" is just a column.
    const record = new Map<string, string>();
    headers.forEach((h, idx) => {
      if (h && h !== "__proto__" && h !== "constructor" && h !== "prototype") {
        record.set(h, cols[idx] ?? "");
      }
    });
    const title = record.get("title") || record.get("topic") || record.get("name") || `Item ${index + 1}`;
    out.push({ title, payloadJson: JSON.stringify(Object.fromEntries(record)) });
  }
  return out;
};

interface QueueAndonDeps {
  readonly db: SqliteDb;
  readonly instrumentation: Instrumentation;
  readonly bus: EventBus;
  readonly notifier: AlertNotifier;
  /** The live config.toml. */
  readonly getConfig: () => FactorifyConfig;
}

export const makeQueueAndonService = (deps: QueueAndonDeps) => {
  const config = deps.getConfig;

  /** Say that a queue keeps failing the same way. It joins the transaction that counted the failure, so that the alert cannot be missed. */
  const raiseAndon = (of: { readonly queueId: string; readonly factoryId: string; readonly runId: string; readonly signature: string; readonly failures: number }) => {
    const { queueId, factoryId, runId, signature, failures } = of;
    const { alerts } = config();
    const alert = {
      title: `Queue "${queueId}" keeps failing the same way`,
      detail: `${failures} failures in a row (${signature}). It runs one at a time until one passes.`,
      fromAddress: alerts.fromAddress,
    };
    const { id: alertId, inserted } = raiseAlert(deps.db.orm, {
      ...alert,
      dedupeKey: `andon:${queueId}:${signature}`,
      kind: "dlq_threshold",
      severity: "critical",
      cooldownMinutes: alerts.dedupeCooldownMinutes,
    });
    const { event } = appendFactoryEvent(
      deps.db.orm,
      makeFactoryEventEnvelope({ eventType: "andon_triggered", actor: "system:andon", queueId, factoryId, runId, payload: { signature, failures, alertId } }),
    );
    return { event, live: { queueId, signature, alertId }, email: inserted ? { ...alert, toAddress: alerts.toAddress } : undefined };
  };

  return {
    pushBatch: (
      queueId: string,
      body: QueuePushBody,
    ): Effect.Effect<
      {
        readonly enqueued: ReadonlyArray<string>;
        readonly skippedDuplicates: number;
        /** The existing run each skipped item matched, in item order. */
        readonly duplicateRunIds: ReadonlyArray<string>;
      },
      ControlPlaneError
    > =>
      Effect.gen(function* () {
        if (body.items.length > MAX_BATCH_ITEMS) {
          return yield* new ControlPlaneError({
            code: "bad_request",
            message: `Batch exceeds maximum of ${MAX_BATCH_ITEMS} items`,
          });
        }
        for (const [index, item] of body.items.entries()) {
          const unreadable = inputRefusal(item.payloadJson);
          if (unreadable !== undefined) {
            return yield* new ControlPlaneError({
              code: "bad_request",
              message: `Item ${index + 1} ("${item.title}"): ${unreadable}. Nothing in this batch was queued`,
            });
          }
          if (item.runId && !isSafeRunId(item.runId)) {
            return yield* new ControlPlaneError({
              code: "bad_request",
              message: `Invalid runId format: "${item.runId}" (use ${SAFE_RUN_ID_RULE})`,
            });
          }
        }

        const ts = new Date().toISOString();
        const priority = body.priority ?? "normal";

        const items = body.items.map((item) => ({ ...item, hash: sha256Hex(`${body.factoryId}::${item.title}::${item.payloadJson}`) }));
        const result = yield* deps.db.withImmediateTx(() => {
          const refusal = factoryRefusal(deps.db.orm, body.factoryId);
          if (refusal !== undefined) return { kind: "refused" as const, message: refusal };
          // The arm a push asks for, if it names one: another arm's run of the same input is other work.
          const { armId: armRef = "auto" } = body;
          const namedArm = armRef === "auto" || armRef === "default" ? null : resolveRunArm(deps.db.orm, body.factoryId, armRef).armId;
          // A named runId is idempotent: the same factory, input and arm again is a duplicate, while any
          // other use of the id refuses the whole batch before anything is written.
          const namedInputs = new Map<string, string>();
          /** The ids of this batch by how a disk that ignores case tells them apart. */
          const byFoldedId = new Map<string, string>();
          const takenIds = new Set<string>();
          for (const item of items) {
            if (item.runId === undefined) continue;
            const named = namedInputs.get(item.runId);
            const existing = findRunInput(deps.db.orm, item.runId);
            const clashes =
              (named !== undefined && named !== item.hash) ||
              (existing !== undefined &&
                (existing.factory_id !== body.factoryId || existing.input_sha256 !== item.hash || (namedArm !== null && existing.arm_id !== namedArm)));
            if (clashes) {
              return { kind: "conflict" as const, message: `Run "${item.runId}" already exists with another factory, input or arm; nothing in this batch was queued` };
            }
            const inBatch = byFoldedId.get(item.runId.toLowerCase()) ?? item.runId;
            const twin = existing ? undefined : inBatch === item.runId ? findTwin(deps.db.orm, item.runId) : inBatch;
            if (twin !== undefined) return { kind: "conflict" as const, message: twinRefusal(item.runId, twin) };
            byFoldedId.set(item.runId.toLowerCase(), item.runId);
            namedInputs.set(item.runId, item.hash);
            if (existing !== undefined) takenIds.add(item.runId);
          }

          // Only here, because a refusal that is returned keeps what was written before it.
          ensureIntakeQueue(deps.db.orm, { id: queueId, updatedAt: ts });
          const findInput = inputFinder(deps.db.orm, { factoryId: body.factoryId, armId: namedArm });
          const enqueued: Array<{ readonly runId: string; readonly title: string; readonly runConfigSha256: string; readonly armId: string }> = [];
          const duplicateRunIds: Array<string> = [];

          for (const item of items) {
            const { hash } = item;
            const duplicateOf =
              item.runId !== undefined && takenIds.has(item.runId)
                ? item.runId
                : findInput({ inputSha256: hash, topicHash: computeTopicHash(body.factoryId, item.title, item.payloadJson) });
            if (duplicateOf !== undefined) {
              duplicateRunIds.push(duplicateOf);
              continue;
            }
            const runId = item.runId ?? newId("run");
            // The arm's config travels with the run so the worker applies the arm's treatment.
            const { armId, config: armConfig } = resolveRunArm(deps.db.orm, body.factoryId, armRef);
            // Payload fields first: the run's own factory, arm and priority always win.
            const runConfig = {
              ...parseJsonObject(item.payloadJson),
              factoryId: body.factoryId,
              armId,
              priority,
              schemaVersion: "1.0.0",
            };
            const runConfigSha256 = hashRunConfig(runConfig);
            const manifest = JSON.stringify({
              runId,
              factoryId: body.factoryId,
              armId,
              inputSha256: hash,
              runConfig,
              runConfigSha256,
              config: armConfig,
              payload: parseJsonObject(item.payloadJson),
            });
            insertQueuedRootRun(deps.db.orm, {
              id: runId,
              factoryId: body.factoryId,
              queueId,
              armId,
              title: item.title,
              inputSha256: hash,
              priority,
              manifestJson: manifest,
              executionTimeoutSec: body.executionTimeoutSec,
              createdAt: ts,
            });
            enqueued.push({ runId, title: item.title, runConfigSha256, armId });
          }
          return { kind: "ok" as const, enqueued, duplicateRunIds };
        });
        if (result.kind === "refused") return yield* new ControlPlaneError({ code: "bad_request", message: result.message });
        if (result.kind === "conflict") return yield* new ControlPlaneError({ code: "conflict", message: result.message });
        const skippedDuplicates = result.duplicateRunIds.length;

        for (const item of result.enqueued) {
          yield* deps.instrumentation.emit({
            eventType: "run_created",
            actor: "operator",
            runId: item.runId,
            factoryId: body.factoryId,
            queueId,
            payload: { armId: item.armId, priority, title: item.title, runConfigSha256: item.runConfigSha256 },
          });
        }
        yield* deps.instrumentation.emit({
          eventType: "queue_batch_pushed",
          actor: "operator",
          factoryId: body.factoryId,
          queueId,
          payload: { count: result.enqueued.length, skippedDuplicates },
        });
        deps.bus.emit("queue.pushed", { queueId, count: result.enqueued.length });
        return { enqueued: result.enqueued.map((e) => e.runId), skippedDuplicates, duplicateRunIds: result.duplicateRunIds };
      }),

    spawnChildWorkflow: (
      parentRunId: string,
      input: ChildWorkflowSpawnInput,
    ): Effect.Effect<SpawnedChildRun, ControlPlaneError> =>
      Effect.gen(function* () {
        if (input.runId !== undefined && !isSafeRunId(input.runId)) {
          return yield* new ControlPlaneError({
            code: "bad_request",
            message: `Invalid child runId "${input.runId}": use ${SAFE_RUN_ID_RULE}`,
          });
        }
        // A workflow may give a child text or a list too, but nothing that would reach it as an empty input.
        if (Option.isNone(decodeJson(input.payloadJson))) {
          return yield* new ControlPlaneError({ code: "bad_request", message: "payloadJson must be JSON that can be read" });
        }
        const at = new Date().toISOString();
        const res = yield* deps.db.withImmediateTx(() =>
          spawnChildRun(deps.db.orm, { ...input, parentRunId, at }, childSpawnContext(deps.db.orm, config().runs, at)),
        );
        if (!res.ok) return yield* new ControlPlaneError({ code: res.code, message: res.message });

        // A repeated spawn created nothing, so there is nothing to announce.
        if (res.created) yield* announceChildSpawn(deps, res.child, input.factoryId);
        return res.child;
      }),

    completeWorkerRun: (
      workerId: string,
      input: WorkerCompleteInput,
      options?: {
        /** What the run's workflow returned, for a parent workflow that waits on this run; absent when it did not finish. */
        readonly value?: Schema.Json | undefined;
        readonly signalsGivenUp?: ReadonlyArray<string> | undefined;
        /** What failed the run's workflow, by its name. */
        readonly errorStep?: string | undefined;
      },
    ): Effect.Effect<{ readonly status: string; readonly andonTriggered: boolean }, ControlPlaneError> =>
      Effect.gen(function* () {
        // Read per completion, so the operator's config.toml (not the built-in defaults) applies.
        const { alerts, retry, adaptiveQueues } = config();
        const andonThreshold = Math.max(1, alerts.andonConsecutiveFailures);
        const ts = new Date().toISOString();

        const outcome = yield* deps.db.withImmediateTx(() => {
          const run = findCompletingRun(deps.db.orm, input.runId);
          if (!run) return { kind: "not_found" as const };
          // A run asked to cancel while this attempt ran ends cancelled, whatever it reports (INV-DUR-007).
          const cancelRequest = pendingCancelRequest(deps.db.orm, input.runId);
          // A failure the worker calls retryable goes back on its queue after the retry backoff
          // while the run has attempts left; any other failure, or the last attempt's, fails it.
          // A worker that was stopped, and could not deregister, hands the run back like one that did.
          const mayRetry = cancelRequest === undefined && !input.ok && input.retryable === true;
          const isReleased = mayRetry && input.errorSignature === SHUTDOWN_SIGNATURE;
          const used = attemptsUsed(deps.db.orm, input.runId);
          const retryAt = mayRetry && !isReleased && used < retry.maxAttempts ? nextNotBefore(used, retry, new Date(ts)) : null;
          const nextStatus =
            cancelRequest !== undefined ? "cancelled" : input.ok ? "passed" : isReleased || retryAt !== null ? "queued" : "failed";
          // Only a run that passed or failed is a trial of its arm. A requeued run has not finished,
          // and a cancelled one was stopped from outside, as was one whose worker stopped or whose
          // spend was refused: each records the attempt's cost only.
          const failureKind = input.ok ? undefined : completionFailureKind(input.errorSignature);
          const score = input.rubricScore0to100 ?? run.rubric_score;
          const armReward =
            nextStatus === "passed"
              ? rewardForPassing(deps.db.orm, { runId: input.runId, factoryId: run.factory_id, score, endedAt: ts })
              : nextStatus === "failed" && failureKind === "stage"
                ? 0
                : null;
          const artifactUri =
            input.artifactUri && input.artifactSha256
              ? currentAddress(deps.db.orm, { uri: input.artifactUri, sha256: input.artifactSha256 })
              : input.artifactUri;
          const transition = transitionRun(deps.db.orm, {
            runId: input.runId,
            from: ["running"],
            to: nextStatus,
            kind: "complete",
            actor: cancelRequest?.sender ?? `worker:${workerId}`,
            ...(cancelRequest !== undefined
              ? { reason: cancelRequest.note ?? "cancel_requested" }
              : isReleased
                ? { reason: SHUTDOWN_SIGNATURE }
                : retryAt !== null
                  ? { reason: "retryable_failure" }
                  : {}),
            set: {
              ...CLEAR_RUN_LEASE,
              // A retried run stays at the step it reached.
              ...(nextStatus === "queued" ? {} : { current_stage: input.stageId }),
              ...reportedResult({
                rubricScore: input.rubricScore0to100,
                blockerCount: input.blockerCount,
                artifactUri,
                artifactSha256: input.artifactSha256,
              }),
              ...(isReleased ? {} : { last_error: input.ok ? null : (input.errorMessage ?? input.errorSignature ?? "stage_failed") }),
              ...(nextStatus === "passed" ? { published_at: ts } : {}),
              arm_reward: armReward,
              ...(retryAt !== null ? { not_before: retryAt } : {}),
            },
            // Only the worker holding a lease that has not expired (the reaper may not have run yet,
            // and the expiry instant belongs to expiry), and only for the claim's attempt.
            where: leaseFence({ workerId, attempt: input.attempt, at: ts }),
            at: ts,
            signalsGivenUp: options?.signalsGivenUp,
            // For a child run, what its parent's child_workflow activity records once the run ends.
            childResult: {
              value: options?.value,
              outputJson: JSON.stringify({ artifactUri: input.artifactUri ?? null, rubricScore: score }),
              failureJson: JSON.stringify({
                signature: input.errorSignature ?? "error",
                message: input.errorMessage ?? "Child workflow failed",
              }),
            },
            event: {
              stageId: input.stageId,
              workerId,
              // The attempt's outcome, and for a failure what failed and whether it may be retried.
              detail: {
                outcome: isReleased ? "released" : nextStatus === "queued" ? "requeued" : nextStatus,
                // A workflow's own end does not say how long its attempt took.
                durationMs: input.durationMs || Date.parse(ts) - Date.parse(attemptStartedAt(deps.db.orm, input.runId, input.attempt) ?? ts),
                costMillicents: input.costMillicents ?? 0,
                artifactSha256: input.artifactSha256 ?? null,
                errorSignature: input.errorSignature ?? null,
                ...(input.ok
                  ? {}
                  : { errorMessage: input.errorMessage ?? null, retryable: input.retryable ?? false, notBefore: retryAt }),
              },
            },
          });
          // A step may have reported the same cost already, and a paid call happened even when the lease
          // has moved on: it counts once, for an attempt the run has actually reached.
          if (input.attempt >= 1 && input.attempt <= run.attempts) recordRunSpend(deps.db.orm, { ...input, ...run }, ts);

          if (!transition.ok) return { kind: "conflict" as const };

          if (input.artifactUri && input.artifactSha256) {
            recordStepOutput(
              deps.db.orm,
              {
                runId: input.runId,
                uri: input.artifactUri,
                sha256: input.artifactSha256,
                mimeType: input.artifactMimeType,
                bytes: input.artifactBytes,
              },
              ts,
            );
          }

          const attemptClosed = closeAttempt(deps.db.orm, {
            runId: input.runId,
            factoryId: run.factory_id,
            queueId: run.queue_id,
            stageId: input.stageId,
            attempt: input.attempt,
            workerId,
            outcome: isReleased ? "released" : nextStatus === "queued" ? "retried" : nextStatus,
            failure:
              retryAt !== null || nextStatus === "failed"
                ? { errorSignature: input.errorSignature, errorMessage: input.errorMessage, errorStep: options?.errorStep }
                : undefined,
            actor: `worker:${workerId}`,
            at: ts,
          });
          // The workflow ran to its end, so no step will read what an operator wrote. One that failed may still, when it is resumed.
          if (options?.value !== undefined) closeWaitingMessages(deps.db.orm, input.runId, ts);
          // After the attempt record, which closing the run's scope would otherwise cancel without its outcome.
          if (cancelRequest !== undefined) closeRunScope(deps.db.orm, input.runId, ts);

          recordArmTrial(deps.db.orm, { factoryId: run.factory_id, armId: run.arm_id, armReward, passed: nextStatus === "passed", at: ts });

          // One stopped from outside, or refused its spend, says nothing about how much room there is.
          const saysHowMuch = nextStatus !== "cancelled" && (failureKind === undefined || failureKind === "stage");
          const signal =
            adaptiveQueues.enabled && saysHowMuch && !input.ok
              ? overloadSignal(deps.db.orm, {
                  runId: input.runId,
                  signature: input.errorSignature,
                  message: input.errorMessage,
                  retryable: input.retryable === true,
                })
              : undefined;

          let andon: ReturnType<typeof raiseAndon> | undefined;
          if (input.ok) {
            clearQueueFailures(deps.db.orm, run.queue_id, ts);
          } else if (nextStatus === "queued" && signal !== undefined) {
            // The queue runs less at once and tries this again. Several runs meet one rate limit together, so
            // counting them would slow the queue to one run before that can help. The last try of each still counts.
          } else if (nextStatus !== "cancelled" && failureKind !== "aborted") {
            // An attempt stopped by a cancellation, a lost lease or a worker restart is not a stage
            // failure, so it never slows the queue. Repeated spend refusals do: each would fail the
            // next run too, and one run at a time keeps the rest of the queue from burning down.
            const signature = `${input.stageId}:${input.errorSignature ?? input.errorMessage ?? "unknown"}`;
            const failures = countQueueFailure(deps.db.orm, { queueId: run.queue_id, signature, at: ts });
            // The queue goes on, one run at a time (queueLimit), so this says it again as the failures go on.
            if (failures % andonThreshold === 0) {
              andon = raiseAndon({ queueId: run.queue_id, factoryId: run.factory_id, runId: input.runId, signature, failures });
            }
          }
          const limitChanged = saysHowMuch
            ? adaptQueueLimit(deps.db.orm, adaptiveQueues, {
                runId: input.runId,
                attempt: input.attempt,
                factoryId: run.factory_id,
                armId: run.arm_id,
                queueId: run.queue_id,
                workerId,
                at: ts,
                ended: input.ok ? "passed" : "failed",
                signal,
              })
            : [];
          return {
            kind: "ok" as const,
            status: nextStatus,
            event: transition.event,
            relatedEvents: [...transition.relatedEvents, ...limitChanged],
            attemptClosed,
            andon,
          };
        });

        if (outcome.kind === "not_found") {
          return yield* new ControlPlaneError({ code: "not_found", message: `Run "${input.runId}" not found` });
        }
        if (outcome.kind === "conflict") {
          return yield* new ControlPlaneError({
            code: "conflict",
            message: `Worker "${workerId}" does not hold an active lease on run "${input.runId}"`,
          });
        }

        const { status, event, relatedEvents, attemptClosed, andon } = outcome;
        const andonTriggered = andon !== undefined;
        deps.instrumentation.announce(attemptClosed);
        // The parent's child settlement, the children's parent-close and a new queue limit were recorded with the transition.
        for (const related of relatedEvents) deps.instrumentation.announce(related);
        deps.instrumentation.announce(event);
        deps.bus.emit("run.completed", {
          runId: input.runId,
          workerId,
          status,
          stageId: input.stageId,
          andonTriggered,
        });

        if (andon !== undefined) {
          deps.instrumentation.announce(andon.event);
          deps.bus.emit("andon.triggered", andon.live);
          if (andon.email !== undefined) yield* deps.notifier.sendAlert(andon.email);
        }

        return { status, andonTriggered };
      }),
  };
};

export type QueueAndonService = ReturnType<typeof makeQueueAndonService>;
