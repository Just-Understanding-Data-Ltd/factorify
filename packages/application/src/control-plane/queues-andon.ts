import { createHash, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { Effect, Option, Schema } from "effect";
import { makeAlerts } from "@tx-agent-kit/audit";
import { resolveRunArm } from "@tx-agent-kit/bandit-arms";
import { defaultFactorifyConfig, type FactorifyConfig } from "@tx-agent-kit/config";
import { hashRunConfig, type RunConfigValue } from "@tx-agent-kit/factories";
import { ensureIntakeQueue } from "@tx-agent-kit/queues";
import {
  attemptsUsed,
  recordSpendEntry,
  insertQueuedRootRun,
  CLEAR_RUN_LEASE,
  closeAttempt,
  computeTopicHash,
  finishCancelRequest,
  isPlannedRun,
  isSafeRunId,
  pendingCancelRequest,
  NEW_RUN_STAGE,
  recordStageOutput,
  nextNotBefore,
  SAFE_RUN_ID_RULE,
  spawnChildRun,
  transitionRun,
  UNSUCCESSFUL_RUN_STATUSES,
} from "@tx-agent-kit/factory-runs";
import type { AlertNotifier, EventBus } from "./adapters";
import type { ExecutionRepo } from "./db/execution-repo";
import type { Instrumentation } from "./instrumentation";
import type { SqliteDb } from "./db/sqlite";
import { fromDomainError } from "./use-case";
import { completionFailureKind } from "./worker-runtime";
import { ControlPlaneError, type ChildWorkflowSpawnInput, type QueuePushBody, type WorkerCompleteInput } from "./schemas";

const MAX_BATCH_ITEMS = 500;

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

const decodePayloadObject = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)));

/** An item's payload as an object of JSON values; anything else (invalid JSON, an array, a scalar) is empty. */
const safeParsePayload = (raw: string): { readonly [key: string]: RunConfigValue } =>
  Option.getOrElse(decodePayloadObject(raw), () => ({}));

/** The fields of the completing run that the completion reads. */
const CompletingRunRows = Schema.Array(
  Schema.Struct({
    factory_id: Schema.String,
    queue_id: Schema.String,
    arm_id: Schema.String,
    attempts: Schema.Number,
    manifest_json: Schema.String,
  }),
);
/** A queue's andon counter. */
const AndonRows = Schema.Array(
  Schema.Struct({ consecutive_failures: Schema.Number, last_failure_sig: Schema.NullOr(Schema.String) }),
);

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

export interface QueueAndonDeps {
  readonly db: SqliteDb;
  readonly execRepo: ExecutionRepo;
  readonly instrumentation: Instrumentation;
  readonly bus: EventBus;
  readonly notifier: AlertNotifier;
  readonly andonThreshold?: number;
  /** The live config.toml; the built-in defaults when absent (tests). */
  readonly getConfig?: () => FactorifyConfig;
}

export const makeQueueAndonService = (deps: QueueAndonDeps) => {
  const config = () => (deps.getConfig ?? (() => defaultFactorifyConfig))();
  const alertLog = makeAlerts(deps.db.orm);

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
        for (const item of body.items) {
          if (item.runId && !isSafeRunId(item.runId)) {
            return yield* new ControlPlaneError({
              code: "bad_request",
              message: `Invalid runId format: "${item.runId}" (use ${SAFE_RUN_ID_RULE})`,
            });
          }
        }

        yield* deps.execRepo.ensureQueue(queueId, "intake", 4);
        const ts = new Date().toISOString();
        const priority = body.priority ?? "normal";

        const items = body.items.map((item) => ({ ...item, hash: sha256(`${body.factoryId}::${item.title}::${item.payloadJson}`) }));
        const result = yield* deps.db.withImmediateTx(() => {
          // A named runId is idempotent: the same factory and input again is a duplicate, while any
          // other use of the id refuses the whole batch before anything is written.
          const namedInputs = new Map<string, string>();
          for (const item of items) {
            if (item.runId === undefined) continue;
            const named = namedInputs.get(item.runId);
            const existing = deps.db.raw.prepare(`SELECT factory_id, input_sha256 FROM factory_runs WHERE id = ?`).get(item.runId);
            const clashes =
              (named !== undefined && named !== item.hash) ||
              (existing !== undefined && (existing["factory_id"] !== body.factoryId || existing["input_sha256"] !== item.hash));
            if (clashes) return { kind: "conflict" as const, runId: item.runId };
            namedInputs.set(item.runId, item.hash);
          }

          const enqueued: Array<{ readonly runId: string; readonly title: string; readonly runConfigSha256: string; readonly armId: string }> = [];
          const duplicateRunIds: Array<string> = [];

          for (const item of items) {
            const { hash } = item;
            // A run a topic proposal created is keyed by its topic hash, which ignores case and spacing.
            // A run that ended without a result does not hold its input, but it does hold its id.
            const existing = deps.db.raw
              .prepare(
                `SELECT id FROM factory_runs WHERE factory_id = ?
                   AND (input_sha256 = ? OR (input_sha256 = ? AND json_extract(manifest_json, '$.topicHash') = input_sha256))
                   AND (id = ? OR status NOT IN (${UNSUCCESSFUL_RUN_STATUSES.map(() => "?").join(", ")})) LIMIT 1`,
              )
              .get(
                body.factoryId,
                hash,
                computeTopicHash(body.factoryId, item.title, item.payloadJson),
                item.runId ?? null,
                ...UNSUCCESSFUL_RUN_STATUSES,
              );
            if (existing) {
              duplicateRunIds.push(String(existing["id"]));
              continue;
            }
            const runId = item.runId ?? `run_${randomUUID().slice(0, 12)}`;
            // The arm's config travels with the run so the worker applies the arm's treatment.
            const { armId, config: armConfig } = resolveRunArm(deps.db.orm, body.factoryId, body.armId ?? "auto");
            // Payload fields first: the run's own factory, arm and priority always win.
            const runConfig = {
              ...safeParsePayload(item.payloadJson),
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
              payload: safeParsePayload(item.payloadJson),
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
        if (result.kind === "conflict") {
          return yield* new ControlPlaneError({
            code: "conflict",
            message: `Run "${result.runId}" already exists with another factory or input; nothing in this batch was queued`,
          });
        }
        const skippedDuplicates = result.duplicateRunIds.length;

        for (const item of result.enqueued) {
          yield* deps.instrumentation.emit({
            eventType: "run_created",
            actor: "operator",
            runId: item.runId,
            factoryId: body.factoryId,
            queueId,
            stageId: NEW_RUN_STAGE,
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
    ): Effect.Effect<
      {
        readonly childRunId: string;
        readonly parentRunId: string;
        readonly parentStageId: string;
        readonly rootRunId: string;
        readonly depth: number;
        readonly activityId: string;
        readonly status: string;
      },
      ControlPlaneError
    > =>
      Effect.gen(function* () {
        if (input.runId !== undefined && !isSafeRunId(input.runId)) {
          return yield* new ControlPlaneError({
            code: "bad_request",
            message: `Invalid child runId "${input.runId}": use ${SAFE_RUN_ID_RULE}`,
          });
        }
        const at = new Date().toISOString();
        const { runs } = config();
        const res = yield* deps.db.withImmediateTx(() =>
          spawnChildRun(
            deps.db.orm,
            { ...input, parentRunId, at },
            {
              maxChildrenPerRun: runs.maxChildrenPerRun,
              defaultParentClosePolicy: runs.parentClosePolicy,
              resolveArm: (factoryId, armRef) => resolveRunArm(deps.db.orm, factoryId, armRef),
              ensureQueue: (queueId) =>
                ensureIntakeQueue(deps.db.orm, {
                  id: queueId,
                  maxConcurrency: 3,
                  cwnd: 1,
                  ssthresh: 3,
                  updatedAt: at,
                }),
            },
          ),
        );
        if (!res.ok) return yield* new ControlPlaneError({ code: res.code, message: res.message });

        // A repeated spawn created nothing, so there is nothing to announce.
        if (res.created) {
          yield* deps.instrumentation.emit({
            eventType: "child_workflow_started",
            actor: "control-plane",
            runId: parentRunId,
            factoryId: input.factoryId,
            stageId: input.parentStageId,
            payload: {
              childRunId: res.child.childRunId,
              depth: res.child.depth,
              activityId: res.child.activityId,
            },
          });
          yield* deps.instrumentation.emit({
            eventType: "run_created",
            actor: "control-plane",
            runId: res.child.childRunId,
            factoryId: input.factoryId,
            payload: {
              parentRunId,
              parentStageId: input.parentStageId,
              depth: res.child.depth,
            },
          });
          deps.bus.emit("run.child_spawned", {
            parentRunId,
            childRunId: res.child.childRunId,
            parentStageId: input.parentStageId,
          });
        }
        return res.child;
      }),

    completeWorkerRun: (
      workerId: string,
      input: WorkerCompleteInput,
      /** `stageReported`: the stage's own completion was already announced, so only the run's is. */
      options?: { readonly stageReported?: boolean },
    ): Effect.Effect<{ readonly status: string; readonly andonTriggered: boolean }, ControlPlaneError> =>
      Effect.gen(function* () {
        // Read per completion, so the operator's config.toml (not the built-in defaults) applies.
        const { alerts, retry } = config();
        const andonThreshold = deps.andonThreshold ?? alerts.andonConsecutiveFailures;
        const ts = new Date().toISOString();

        const outcome = yield* deps.db.withImmediateTx(() => {
          const [run] = Schema.decodeUnknownSync(CompletingRunRows)(
            deps.db.orm.all(sql`SELECT factory_id, queue_id, arm_id, attempts, manifest_json FROM factory_runs WHERE id = ${input.runId}`),
          );
          if (!run) return { kind: "not_found" as const };
          // A run asked to cancel while this attempt ran ends cancelled, whatever it reports (INV-DUR-007).
          const cancelRequest = pendingCancelRequest(deps.db.orm, input.runId);
          // A failure the worker calls retryable goes back on its queue after the retry backoff
          // while the run has attempts left; any other failure, or the last attempt's, fails it.
          const used = attemptsUsed(deps.db.orm, { id: input.runId, attempts: run.attempts, planned: isPlannedRun(run.manifest_json) });
          const retryAt =
            cancelRequest === undefined && !input.ok && input.retryable === true && used < retry.maxAttempts
              ? nextNotBefore(used, retry, new Date(ts))
              : null;
          const nextStatus =
            cancelRequest !== undefined ? "cancelled" : input.ok ? "passed" : retryAt !== null ? "queued" : "failed";
          const transition = transitionRun(deps.db.orm, {
            runId: input.runId,
            from: ["running"],
            to: nextStatus,
            kind: "complete",
            actor: cancelRequest?.sender ?? `worker:${workerId}`,
            ...(cancelRequest !== undefined
              ? { reason: cancelRequest.note ?? "cancel_requested" }
              : retryAt !== null
                ? { reason: "retryable_failure" }
                : {}),
            set: {
              ...CLEAR_RUN_LEASE,
              // A retried run stays at the stage it was claimed at, or a planned one at the stage it reached.
              ...(retryAt === null ? { current_stage: input.stageId } : {}),
              rubric_score: sql`COALESCE(${input.rubricScore0to100 ?? null}, rubric_score)`,
              blocker_count: sql`COALESCE(${input.blockerCount ?? null}, blocker_count)`,
              final_artifact_uri: sql`COALESCE(${input.artifactUri ?? null}, final_artifact_uri)`,
              final_artifact_sha256: sql`COALESCE(${input.artifactSha256 ?? null}, final_artifact_sha256)`,
              cost_millicents: sql`cost_millicents + ${input.costMillicents ?? 0}`,
              last_error: input.ok ? null : (input.errorMessage ?? input.errorSignature ?? "stage_failed"),
              ...(nextStatus === "passed" ? { published_at: ts } : {}),
              ...(retryAt !== null ? { not_before: retryAt } : {}),
            },
            // Only the worker holding a lease that has not expired (the reaper may not have run yet,
            // and the expiry instant belongs to expiry), and only for the claim's attempt.
            where: sql`leased_by_worker = ${workerId} AND lease_expires_at > ${ts} AND attempts = ${input.attempt}`,
            at: ts,
            // For a child run, what its parent's child_workflow activity records once the run ends.
            childResult: {
              durationMs: input.durationMs,
              outputJson: JSON.stringify({ artifactUri: input.artifactUri ?? null, rubricScore: input.rubricScore0to100 ?? null }),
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
                outcome: nextStatus === "queued" ? "requeued" : nextStatus,
                durationMs: input.durationMs,
                costMillicents: input.costMillicents ?? 0,
                artifactSha256: input.artifactSha256 ?? null,
                errorSignature: input.errorSignature ?? null,
                ...(input.ok
                  ? {}
                  : { errorMessage: input.errorMessage ?? null, retryable: input.retryable ?? false, notBefore: retryAt }),
              },
            },
          });
          const recordSpend = (): boolean => recordSpendEntry(deps.db.orm, { ...input, ...run }, ts);

          if (!transition.ok) {
            // The lease moved on, but the paid call for this attempt still happened: keep its cost
            // (once) so spend caps see it. Only for an attempt the run has actually reached.
            if (input.attempt >= 1 && input.attempt <= run.attempts && recordSpend()) {
              deps.db.raw
                .prepare(`UPDATE factory_runs SET cost_millicents = cost_millicents + ?, updated_at = ? WHERE id = ?`)
                .run(input.costMillicents ?? 0, ts, input.runId);
            }
            return { kind: "conflict" as const, run };
          }

          if (input.artifactUri && input.artifactSha256) {
            recordStageOutput(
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

          recordSpend();
          const attemptClosed = closeAttempt(deps.db.orm, {
            runId: input.runId,
            factoryId: run.factory_id,
            queueId: run.queue_id,
            stageId: input.stageId,
            attempt: input.attempt,
            workerId,
            outcome: nextStatus === "queued" ? "retried" : nextStatus,
            failure:
              nextStatus === "queued" || nextStatus === "failed"
                ? { errorSignature: input.errorSignature, errorMessage: input.errorMessage }
                : undefined,
            actor: `worker:${workerId}`,
            at: ts,
          });
          // After the attempt record, which closing the run's scope would otherwise cancel without its outcome.
          if (cancelRequest !== undefined) finishCancelRequest(deps.db.orm, input.runId, ts);

          // A Beta reward lives in [0, 1]: an out-of-range score must not drive reward_sum negative.
          // Only a run that passed or failed is a trial of its arm. A requeued run has not finished,
          // and a cancelled one was stopped from outside, as was one whose worker stopped or whose
          // spend was refused: each records the attempt's cost only.
          const failureKind = input.ok ? undefined : completionFailureKind(input.errorSignature);
          const trial = nextStatus === "passed" || (nextStatus === "failed" && failureKind === "stage");
          const reward = trial && input.ok ? Math.min(1, Math.max(0, (input.rubricScore0to100 ?? 85) / 100)) : 0;
          deps.db.raw
            .prepare(
              `UPDATE bandit_arms
               SET trials = trials + ?,
                   successes = successes + ?,
                   reward_sum = reward_sum + ?,
                   total_cost_millicents = total_cost_millicents + ?,
                   updated_at = ?
               WHERE factory_id = ? AND (id = ? OR slug = ?)`,
            )
            .run(
              trial ? 1 : 0,
              trial && input.ok ? 1 : 0,
              reward,
              input.costMillicents ?? 0,
              ts,
              run.factory_id,
              run.arm_id,
              run.arm_id,
            );

          let andonTriggered = false;
          let andonSig = "";
          if (input.ok) {
            deps.db.raw
              .prepare(`UPDATE queues SET consecutive_failures = 0, last_failure_sig = NULL, updated_at = ? WHERE id = ?`)
              .run(ts, run.queue_id);
          } else if (nextStatus !== "cancelled" && failureKind !== "aborted") {
            // An attempt stopped by a cancellation, a lost lease or a worker restart is not a stage
            // failure, so it never pauses the queue. Repeated spend refusals do: each would fail the
            // next run too, and pausing keeps the rest of the queue from burning down.
            const sig = `${input.stageId}:${input.errorSignature ?? input.errorMessage ?? "unknown"}`;
            const [q] = Schema.decodeUnknownSync(AndonRows)(
              deps.db.orm.all(sql`SELECT consecutive_failures, last_failure_sig FROM queues WHERE id = ${run.queue_id}`),
            );
            const nextCount = q && q.last_failure_sig === sig ? q.consecutive_failures + 1 : 1;
            const pause = nextCount >= andonThreshold;
            deps.db.raw
              .prepare(
                `UPDATE queues
                 SET consecutive_failures = ?, last_failure_sig = ?, status = CASE WHEN ? THEN 'paused' ELSE status END, updated_at = ?
                 WHERE id = ?`,
              )
              .run(nextCount, sig, pause ? 1 : 0, ts, run.queue_id);
            if (pause) {
              andonTriggered = true;
              andonSig = sig;
            }
          }
          return {
            kind: "ok" as const,
            run,
            status: nextStatus,
            event: transition.event,
            relatedEvents: transition.relatedEvents,
            attemptClosed,
            andonTriggered,
            andonSig,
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

        const { run, status, event, relatedEvents, attemptClosed, andonTriggered, andonSig } = outcome;
        deps.instrumentation.announce(attemptClosed);
        if (options?.stageReported !== true) {
          yield* deps.instrumentation.emit({
            eventType: "run_stage_completed",
            actor: `worker:${workerId}`,
            runId: input.runId,
            factoryId: run.factory_id,
            queueId: run.queue_id,
            stageId: input.stageId,
            workerId,
            ...(input.sessionId ? { sessionId: input.sessionId } : {}),
            payload: {
              ok: input.ok,
              durationMs: input.durationMs,
              costMillicents: input.costMillicents ?? 0,
              rubricScore: input.rubricScore0to100 ?? null,
            },
          });
        }
        // The parent's child settlement and the children's parent-close were recorded with the transition.
        for (const related of relatedEvents) deps.instrumentation.announce(related);
        deps.instrumentation.announce(event);
        deps.bus.emit("run.completed", {
          runId: input.runId,
          workerId,
          status,
          stageId: input.stageId,
          andonTriggered,
        });

        if (andonTriggered) {
          const alertTitle = `Andon cord pulled on queue "${run.queue_id}"`;
          const alertDetail = `${andonThreshold} consecutive identical failures (${andonSig})`;
          const res = yield* alertLog.raiseDeduped({
            dedupeKey: `andon:${run.queue_id}:${andonSig}`,
            kind: "dlq_threshold",
            severity: "critical",
            title: alertTitle,
            detail: alertDetail,
            fromAddress: alerts.fromAddress,
            cooldownMinutes: alerts.dedupeCooldownMinutes,
          }).pipe(Effect.mapError(fromDomainError));
          yield* deps.instrumentation.emit({
            eventType: "andon_triggered",
            actor: "system:andon",
            queueId: run.queue_id,
            factoryId: run.factory_id,
            runId: input.runId,
            payload: { signature: andonSig, alertId: res.id },
          });
          deps.bus.emit("andon.triggered", {
            queueId: run.queue_id,
            signature: andonSig,
            alertId: res.id,
          });
          if (res.inserted) {
            yield* deps.notifier.sendAlert({
              title: alertTitle,
              detail: alertDetail,
              fromAddress: alerts.fromAddress,
              toAddress: alerts.toAddress,
            });
          }
        }

        return { status, andonTriggered };
      }),
  };
};

export type QueueAndonService = ReturnType<typeof makeQueueAndonService>;
