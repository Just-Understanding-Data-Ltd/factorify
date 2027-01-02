import { Effect, Option, type Schema } from "effect";
import { closeWaitingMessages } from "@domains/agents";
import { raiseAlert } from "@domains/audit";
import { currentPacing, recordArmTrial, resolveRunArm, runArms } from "@domains/bandit-arms";
import { type FactorifyConfig, pacingOf } from "@factorify/config";
import { hashRunConfig } from "@domains/factories";
import { clearQueueFailures, countQueueFailure, ensureIntakeQueue } from "@domains/queues";
import {
  countedArm,
  appendFactoryEvent,
  attemptStartedAt,
  factoryRefusal,
  recordRunSpend,
  insertQueuedRootRun,
  workspaceStartRefusal,
  CLEAR_RUN_LEASE,
  closeAttempt,
  closeRunScope,
  computeTopicHash,
  findRunInput,
  findRunRow,
  findTwin,
  twinRefusal,
  inputFinder,
  inputMisfit,
  inputRefusal,
  isSafeRunId,
  leaseFence,
  makeFactoryEventEnvelope,
  pendingCancelRequest,
  currentAddress,
  recordStepOutput,
  SAFE_RUN_ID_RULE,
  sha256Hex,
  spawnChildRun,
  type ChildWorkflowSpawnInput,
  type SpawnedChildRun,
  transitionRun,
} from "@domains/factory-runs";
import { type ControlPlaneError, type ControlPlaneSqlite, decodeJson, inTransaction, newId, parseJsonObject, refuse } from "@factorify/runtime";
import { SUPERVISOR_QUEUE_ID } from "@factorify/supervisor/launch";
import type { AlertNotifier, EventBus } from "../platform/adapters";
import type { SqliteDb } from "../platform/db/sqlite";
import type { Instrumentation } from "../platform/instrumentation";
import { MAX_BATCH_ITEMS, type QueuePushBody } from "../platform/schemas";
import { oneLine } from "../platform/words";
import { announceChildSpawn, childSpawnContext } from "./child-spawn";
import { adaptQueueLimit, overloadSignal } from "./queue-limit";
import { type AttemptCompletion, parseCsvRows, planAttemptCompletion } from "./queues-andon-plan";

export type { AttemptCompletion };

/**
 * Every data row becomes an item, whose input `inputOf` makes of its cells by the names of their columns. The batch
 * limit is enforced by pushBatch, so an oversized CSV is refused with 400 instead of being silently cut short.
 */
export const parseCsvToItems = (
  csvText: string,
  inputOf: (cells: ReadonlyMap<string, string>) => Schema.JsonObject = Object.fromEntries,
): Effect.Effect<ReadonlyArray<{ readonly title: string; readonly payloadJson: string }>, ControlPlaneError> => {
  const [first, ...dataRows] = parseCsvRows(csvText);
  const headings = first?.cells ?? [];
  return Effect.forEach(dataRows, ({ start, cells }, index) => {
    const lost = cells.find((cell, column) => cell !== "" && headings.slice(column).every((heading) => heading === ""));
    if (lost !== undefined) {
      const line = csvText.slice(0, start).split(/\r\n|\r|\n/).length;
      return Effect.fail(
        refuse(
          "bad_request",
          `Line ${line} has a cell under no heading ("${oneLine(lost)}"). A cell that holds a separator goes in quotes. Nothing in this CSV was queued`,
        ),
      );
    }
    const record = new Map<string, string>();
    headings.forEach((heading, column) => {
      if (heading && heading !== "__proto__" && heading !== "constructor" && heading !== "prototype") {
        record.set(heading, cells[column] ?? "");
      }
    });
    const under = (name: string) => [...record].find(([heading, cell]) => heading.toLowerCase() === name && cell !== "")?.[1];
    return Effect.succeed({
      title: under("title") ?? under("topic") ?? under("name") ?? `Item ${index + 1}`,
      payloadJson: JSON.stringify(inputOf(record)),
    });
  });
};

interface QueueAndonDeps {
  readonly db: SqliteDb;
  readonly instrumentation: Instrumentation;
  readonly bus: EventBus;
  readonly notifier: AlertNotifier;
  /** The live config.toml. */
  readonly getConfig: () => FactorifyConfig;
}

type HashedBatchItem = {
  readonly runId?: string | undefined;
  readonly title: string;
  readonly payloadJson: string;
  readonly hash: string;
};

/** Validate explicit runIds within a batch for duplicates, clashes, and case-folded twins. */
const validateNamedBatchIds = (
  tx: ControlPlaneSqlite,
  items: ReadonlyArray<HashedBatchItem>,
  context: { readonly factoryId: string; readonly namedArm: string | null; readonly workspaceId: string | null },
): { readonly ok: true; readonly takenIds: ReadonlySet<string> } | { readonly ok: false; readonly error: ControlPlaneError } => {
  const namedInputs = new Map<string, string>();
  const byFoldedId = new Map<string, string>();
  const takenIds = new Set<string>();
  for (const item of items) {
    if (item.runId === undefined) continue;
    const named = namedInputs.get(item.runId);
    const existing = findRunInput(tx, item.runId);
    const existingClashes =
      existing !== undefined &&
      (existing.factory_id !== context.factoryId ||
        existing.input_sha256 !== item.hash ||
        (context.namedArm !== null && existing.arm_id !== context.namedArm) ||
        existing.workspace_id !== context.workspaceId);
    if ((named !== undefined && named !== item.hash) || existingClashes) {
      return {
        ok: false,
        error: refuse("conflict", `Run "${item.runId}" already exists with another factory, title, input, arm or workspace; nothing in this batch was queued`),
      };
    }
    const inBatch = byFoldedId.get(item.runId.toLowerCase()) ?? item.runId;
    const twin = existing ? undefined : inBatch === item.runId ? findTwin(tx, item.runId) : inBatch;
    if (twin !== undefined) return { ok: false, error: refuse("conflict", twinRefusal(item.runId, twin)) };
    byFoldedId.set(item.runId.toLowerCase(), item.runId);
    namedInputs.set(item.runId, item.hash);
    if (existing !== undefined) takenIds.add(item.runId);
  }
  return { ok: true, takenIds };
};

const raiseQueueAndon = (
  db: ControlPlaneSqlite,
  alerts: FactorifyConfig["alerts"],
  of: { readonly queueId: string; readonly factoryId: string; readonly runId: string; readonly signature: string; readonly failures: number },
) => {
  const { queueId, factoryId, runId, signature, failures } = of;
  const alert = {
    title: `Queue "${queueId}" keeps failing the same way`,
    detail: `${failures} failures in a row (${signature}). It runs one at a time until one passes or waits for a person.`,
    fromAddress: alerts.fromAddress,
  };
  const { id: alertId, inserted } = raiseAlert(db, {
    ...alert,
    factoryId,
    runId,
    dedupeKey: `andon:${queueId}:${signature}`,
    kind: "dlq_threshold",
    severity: "critical",
    cooldownMinutes: alerts.dedupeCooldownMinutes,
  });
  const { event } = appendFactoryEvent(
    db,
    makeFactoryEventEnvelope({ eventType: "andon_triggered", actor: "system:andon", queueId, factoryId, runId, payload: { signature, failures, alertId } }),
  );
  return { event, live: { queueId, signature, alertId }, email: inserted ? { ...alert, toAddress: alerts.toAddress } : undefined };
};

/** Record queue failure streak, optional Andon alert, and adaptive concurrency adjustments. */
const applyQueueCompletionFeedback = (
  tx: ControlPlaneSqlite,
  cfg: FactorifyConfig,
  params: {
    readonly run: { readonly factory_id: string; readonly arm_id: string; readonly queue_id: string };
    readonly input: AttemptCompletion;
    readonly workerId: string;
    readonly nextStatus: string;
    readonly failureKind: string | undefined;
    readonly at: string;
  },
) => {
  const { run, input, workerId, nextStatus, failureKind, at } = params;
  const andonThreshold = Math.max(1, cfg.alerts.andonConsecutiveFailures);
  const isNeverSlowed = run.queue_id === SUPERVISOR_QUEUE_ID;
  const saysHowMuch = !isNeverSlowed && nextStatus !== "cancelled" && (failureKind === undefined || failureKind === "stage");
  const signal =
    cfg.adaptiveQueues.enabled && saysHowMuch && !input.ok
      ? overloadSignal(tx, {
          runId: input.runId,
          signature: input.errorSignature,
          message: input.errorMessage,
          retryable: input.retryable === true,
        })
      : undefined;

  let andon: ReturnType<typeof raiseQueueAndon> | undefined;
  if (input.ok) {
    clearQueueFailures(tx, run.queue_id, at);
  } else if (!(nextStatus === "queued" && signal !== undefined) && !isNeverSlowed && nextStatus !== "cancelled" && failureKind !== "aborted" && failureKind !== "budget") {
    const signature = `${input.stageId}:${input.errorSignature ?? input.errorMessage ?? "unknown"}`;
    const failures = countQueueFailure(tx, { queueId: run.queue_id, signature, at });
    if (failures % andonThreshold === 0) {
      andon = raiseQueueAndon(tx, cfg.alerts, { queueId: run.queue_id, factoryId: run.factory_id, runId: input.runId, signature, failures });
    }
  }

  const limitChanged = saysHowMuch
    ? adaptQueueLimit(tx, cfg.adaptiveQueues, {
        runId: input.runId,
        attempt: input.attempt,
        factoryId: run.factory_id,
        armId: run.arm_id,
        queueId: run.queue_id,
        workerId,
        at,
        ended: input.ok ? "passed" : "failed",
        signal,
      })
    : [];

  return { andon, limitChanged };
};

const pushBatchTx = (
  tx: ControlPlaneSqlite,
  queueId: string,
  body: QueuePushBody,
  items: ReadonlyArray<HashedBatchItem>,
  context: { readonly cfg: FactorifyConfig; readonly priority: NonNullable<QueuePushBody["priority"]>; readonly workspaceId: string | null; readonly at: string },
) => {
  const refusal = factoryRefusal(tx, body.factoryId);
  if (refusal !== undefined) return refuse("bad_request", refusal);
  const { armId: armRef = "auto" } = body;
  const pacing = currentPacing(tx, pacingOf(context.cfg));
  const namedArm = armRef === "auto" || armRef === "default" ? null : resolveRunArm(tx, body.factoryId, armRef, pacing).armId;
  const validated = validateNamedBatchIds(tx, items, { factoryId: body.factoryId, namedArm, workspaceId: context.workspaceId });
  if (!validated.ok) return validated.error;
  const { takenIds } = validated;

  const findInput = inputFinder(tx, { factoryId: body.factoryId, armId: namedArm, workspaceId: context.workspaceId });
  const duplicateOf = ({ runId, title, payloadJson, hash }: HashedBatchItem): string | undefined =>
    runId !== undefined && takenIds.has(runId) ? runId : findInput({ inputSha256: hash, topicHash: computeTopicHash(body.factoryId, title, payloadJson) });
  const misfit = inputMisfit(tx, body.factoryId);
  for (const [index, item] of items.entries()) {
    const why = misfit(parseJsonObject(item.payloadJson));
    if (why !== undefined && duplicateOf(item) === undefined) {
      return refuse("bad_request", `Item ${index + 1} ("${item.title}") ${why}. Nothing in this batch was queued`);
    }
  }

  const overBudget = items.some((item) => duplicateOf(item) === undefined) ? workspaceStartRefusal(tx, context.workspaceId, context.at) : undefined;
  if (overBudget !== undefined) return overBudget;

  ensureIntakeQueue(tx, { id: queueId, updatedAt: context.at });
  const enqueued: Array<{ readonly runId: string; readonly title: string; readonly runConfigSha256: string; readonly armId: string }> = [];
  const duplicateRunIds: Array<string> = [];
  const nextArm = runArms(tx, body.factoryId, armRef, pacing);
  for (const item of items) {
    const existing = duplicateOf(item);
    if (existing !== undefined) {
      duplicateRunIds.push(existing);
      continue;
    }
    const runId = item.runId ?? newId("run");
    const { armId, config: armConfig, why } = nextArm();
    const payload = parseJsonObject(item.payloadJson);
    const runConfig = { ...payload, factoryId: body.factoryId, armId, priority: context.priority, schemaVersion: "1.0.0" };
    const runConfigSha256 = hashRunConfig(runConfig);
    const manifest = JSON.stringify({ runId, factoryId: body.factoryId, armId, ...why, inputSha256: item.hash, runConfig, runConfigSha256, config: armConfig, payload });
    insertQueuedRootRun(tx, {
      id: runId,
      factoryId: body.factoryId,
      queueId,
      armId,
      title: item.title,
      inputSha256: item.hash,
      priority: context.priority,
      manifestJson: manifest,
      executionTimeoutSec: body.executionTimeoutSec,
      workspaceId: context.workspaceId,
      createdAt: context.at,
    });
    enqueued.push({ runId, title: item.title, runConfigSha256, armId });
  }
  const push = { actor: "operator", factoryId: body.factoryId, queueId };
  const events = [
    ...enqueued.map(({ runId, armId, title, runConfigSha256 }) =>
      makeFactoryEventEnvelope({
        ...push,
        eventType: "run_created",
        runId,
        payload: { armId, priority: context.priority, title, runConfigSha256, ...(context.workspaceId === null ? {} : { workspaceId: context.workspaceId }) },
      }),
    ),
    makeFactoryEventEnvelope({ ...push, eventType: "queue_batch_pushed", payload: { count: enqueued.length, skippedDuplicates: duplicateRunIds.length } }),
  ].map((event) => appendFactoryEvent(tx, event).event);
  return { enqueued, duplicateRunIds, events };
};

const completeWorkerRunTx = (
  tx: ControlPlaneSqlite,
  workerId: string,
  input: AttemptCompletion,
  cfg: FactorifyConfig,
  ts: string,
) => {
  const run = findRunRow(tx, input.runId);
  if (!run) return refuse("not_found", `Run "${input.runId}" not found`);
  const cancelRequest = pendingCancelRequest(tx, input.runId);
  const plan = planAttemptCompletion(tx, input, run, cfg.retry, { cancelRequest, at: ts });
  const { artifact } = input;
  const lastError = input.ok ? null : (input.errorMessage ?? input.errorSignature ?? "stage_failed");

  const transition = transitionRun(tx, {
    runId: input.runId,
    from: ["running"],
    to: plan.nextStatus,
    kind: "complete",
    actor: cancelRequest?.sender ?? `worker:${workerId}`,
    ...(plan.transitionReason === undefined ? {} : { reason: plan.transitionReason }),
    set: {
      ...CLEAR_RUN_LEASE,
      ...(plan.nextStatus === "queued" ? {} : { current_stage: input.stageId }),
      ...(artifact ? { final_artifact_uri: currentAddress(tx, artifact), final_artifact_sha256: artifact.sha256 } : {}),
      ...(plan.isReleased ? {} : { last_error: lastError }),
      ...(plan.nextStatus === "passed" ? { published_at: ts } : {}),
      arm_reward: plan.armReward,
      ...(plan.retryAt !== null ? { not_before: plan.retryAt } : {}),
    },
    where: leaseFence({ workerId, attempt: input.attempt, at: ts }),
    at: ts,
    signalsGivenUp: input.signalsGivenUp,
    childResult: {
      value: input.value,
      outputJson: JSON.stringify({ artifactUri: artifact?.uri ?? null, rubricScore: run.rubric_score }),
      failureJson: JSON.stringify({
        signature: input.errorSignature ?? "error",
        message: input.errorMessage ?? "Child workflow failed",
        failure: input.errorFailure,
      }),
    },
    event: {
      stageId: input.stageId,
      workerId,
      detail: {
        outcome: plan.eventOutcome,
        durationMs: input.durationMs || Date.parse(ts) - Date.parse(attemptStartedAt(tx, input.runId, input.attempt) ?? ts),
        costMillicents: input.costMillicents ?? 0,
        artifactSha256: artifact?.sha256 ?? null,
        errorSignature: input.errorSignature ?? null,
        ...(input.ok ? {} : { errorMessage: input.errorMessage ?? null, retryable: input.retryable ?? false, notBefore: plan.retryAt }),
      },
    },
  });
  if (input.attempt >= 1 && input.attempt <= run.attempts) recordRunSpend(tx, { ...input, ...run }, ts);
  if (!transition.ok) return refuse("conflict", `Worker "${workerId}" does not hold an active lease on run "${input.runId}"`);
  if (artifact) recordStepOutput(tx, { runId: input.runId, ...artifact }, ts);

  const attemptClosed = closeAttempt(tx, {
    runId: input.runId,
    factoryId: run.factory_id,
    queueId: run.queue_id,
    stageId: input.stageId,
    attempt: input.attempt,
    workerId,
    outcome: plan.attemptOutcome,
    failure:
      plan.retryAt !== null || plan.nextStatus === "failed"
        ? { errorSignature: input.errorSignature, errorMessage: input.errorMessage, errorStep: input.errorStep, ...(plan.paid ? { paid: plan.paid } : {}) }
        : undefined,
    actor: `worker:${workerId}`,
    at: ts,
  });
  if (input.value !== undefined) closeWaitingMessages(tx, input.runId, ts);
  if (cancelRequest !== undefined) closeRunScope(tx, input.runId, ts);
  recordArmTrial(tx, { factoryId: run.factory_id, armId: countedArm(run), armReward: plan.armReward, passed: plan.nextStatus === "passed", at: ts });

  const { andon, limitChanged } = applyQueueCompletionFeedback(tx, cfg, {
    run,
    input,
    workerId,
    nextStatus: plan.nextStatus,
    failureKind: plan.failureKind,
    at: ts,
  });
  return {
    status: plan.nextStatus,
    event: transition.event,
    relatedEvents: [...transition.relatedEvents, ...limitChanged],
    attemptClosed,
    andon,
  };
};

export const makeQueueAndonService = (deps: QueueAndonDeps) => {
  const config = deps.getConfig;

  return {
    pushBatch: (
      queueId: string,
      body: QueuePushBody,
    ): Effect.Effect<
      {
        readonly enqueued: ReadonlyArray<string>;
        readonly skippedDuplicates: number;
        readonly duplicateRunIds: ReadonlyArray<string>;
      },
      ControlPlaneError
    > =>
      Effect.gen(function* () {
        if (body.items.length > MAX_BATCH_ITEMS) {
          return yield* refuse("bad_request", `Batch exceeds maximum of ${MAX_BATCH_ITEMS} items`);
        }
        for (const [index, item] of body.items.entries()) {
          const unreadable = inputRefusal(item.payloadJson);
          if (unreadable !== undefined) {
            return yield* refuse("bad_request", `Item ${index + 1} ("${item.title}"): ${unreadable}. Nothing in this batch was queued`);
          }
          if (item.runId && !isSafeRunId(item.runId)) {
            return yield* refuse("bad_request", `Invalid runId format: "${item.runId}" (use ${SAFE_RUN_ID_RULE})`);
          }
        }
        const items = body.items.map((item) => ({ ...item, hash: sha256Hex(`${body.factoryId}::${item.title}::${item.payloadJson}`) }));
        const result = yield* inTransaction(deps.db.orm, (tx) =>
          pushBatchTx(tx, queueId, body, items, {
            cfg: config(),
            priority: body.priority ?? "normal",
            workspaceId: body.workspaceId ?? null,
            at: new Date().toISOString(),
          }),
        );
        for (const event of result.events) deps.instrumentation.announce(event);
        deps.bus.emit("queue.pushed", { queueId, count: result.enqueued.length });
        return {
          enqueued: result.enqueued.map((e) => e.runId),
          skippedDuplicates: result.duplicateRunIds.length,
          duplicateRunIds: result.duplicateRunIds,
        };
      }),

    spawnChildWorkflow: (
      parentRunId: string,
      input: ChildWorkflowSpawnInput,
    ): Effect.Effect<SpawnedChildRun, ControlPlaneError> =>
      Effect.gen(function* () {
        if (input.runId !== undefined && !isSafeRunId(input.runId)) {
          return yield* refuse("bad_request", `Invalid child runId "${input.runId}": use ${SAFE_RUN_ID_RULE}`);
        }
        if (Option.isNone(decodeJson(input.payloadJson))) {
          return yield* refuse("bad_request", "payloadJson must be JSON that can be read");
        }
        const at = new Date().toISOString();
        const { created, child } = yield* inTransaction(deps.db.orm, (tx) =>
          spawnChildRun(tx, { ...input, parentRunId, at }, childSpawnContext(tx, config(), at)),
        );
        if (created) yield* announceChildSpawn(deps, child, input.factoryId);
        return child;
      }),

    completeWorkerRun: (
      workerId: string,
      input: AttemptCompletion,
    ): Effect.Effect<{ readonly status: string; readonly andonTriggered: boolean }, ControlPlaneError> =>
      Effect.gen(function* () {
        const { status, event, relatedEvents, attemptClosed, andon } = yield* inTransaction(deps.db.orm, (tx) =>
          completeWorkerRunTx(tx, workerId, input, config(), new Date().toISOString()),
        );
        const andonTriggered = andon !== undefined;
        deps.instrumentation.announce(attemptClosed);
        for (const related of relatedEvents) deps.instrumentation.announce(related);
        deps.instrumentation.announce(event);
        deps.bus.emit("run.completed", { runId: input.runId, workerId, status, stageId: input.stageId, andonTriggered });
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
