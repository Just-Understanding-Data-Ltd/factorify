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
  attemptsUsed,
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
  hadCost,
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
  rewardForPassing,
  nextNotBefore,
  SAFE_RUN_ID_RULE,
  sha256Hex,
  spawnChildRun,
  type ChildWorkflowSpawnInput,
  type SpawnedChildRun,
  transitionRun,
} from "@domains/factory-runs";
import { type ControlPlaneError, decodeJson, inTransaction, newId, parseJsonObject, refuse } from "@factorify/runtime";
import type { Artifact } from "@factorify/sdk/protocol";
import { SUPERVISOR_QUEUE_ID } from "@factorify/supervisor/launch";
import type { AlertNotifier, EventBus } from "../platform/adapters";
import { announceChildSpawn, childSpawnContext } from "./child-spawn";
import type { Instrumentation } from "../platform/instrumentation";
import type { SqliteDb } from "../platform/db/sqlite";
import { oneLine } from "../platform/words";
import { adaptQueueLimit, overloadSignal } from "./queue-limit";
import { completionFailureKind, SHUTDOWN_SIGNATURE } from "./worker-runtime";
import { MAX_BATCH_ITEMS, type QueuePushBody, type WorkerCompleteInput } from "../platform/schemas";

/** What may stand between the fields of a CSV. A spreadsheet writes semicolons where commas are for decimals. */
const SEPARATORS = [",", ";", "\t"];

/**
 * Splits CSV text into rows of cells, without the empty ones, each with where it starts. Quoted cells may hold
 * separators, doubled quotes and line breaks. The first separator in the first line is the one of the whole text. Where
 * that has none, there is one column, and each line is one cell (INV-DISPATCH-100).
 */
const parseCsvRows = (csvText: string) => {
  const rows: Array<{ readonly start: number; readonly cells: ReadonlyArray<string> }> = [];
  let start = 0;
  let row: Array<string> = [];
  let field = "";
  let quoted = false;
  let separator: string | undefined;
  const endField = () => {
    row.push(field.trim());
    field = "";
  };
  const endRow = () => {
    endField();
    if (row.some((cell) => cell !== "")) rows.push({ start, cells: row });
    row = [];
  };
  for (let i = 0; i < csvText.length; i += 1) {
    const ch = csvText.charAt(i);
    if (quoted) {
      if (ch !== '"') field += ch;
      else if (csvText[i + 1] === '"') {
        field += '"';
        i += 1;
      } else quoted = false;
    } else if (ch === '"' && field.trim() === "") quoted = true;
    else if (ch === "\n" || ch === "\r") {
      endRow();
      start = i + 1;
    } else {
      if (rows.length === 0 && SEPARATORS.includes(ch)) separator ??= ch;
      if (ch === separator) endField();
      else field += ch;
    }
  }
  endRow();
  return rows;
};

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
    // Beyond the last heading, as when a cell with a comma in it has no quotes.
    const lost = cells.find((cell, column) => cell !== "" && headings.slice(column).every((heading) => heading === ""));
    if (lost !== undefined) {
      const line = csvText.slice(0, start).split(/\r\n|\r|\n/).length;
      return Effect.fail(refuse("bad_request", `Line ${line} has a cell under no heading ("${oneLine(lost)}"). A cell that holds a separator goes in quotes. Nothing in this CSV was queued`));
    }
    // A Map, not an object: a header named "__proto__" or "constructor" is just a column.
    const record = new Map<string, string>();
    headings.forEach((heading, column) => {
      if (heading && heading !== "__proto__" && heading !== "constructor" && heading !== "prototype") {
        record.set(heading, cells[column] ?? "");
      }
    });
    const under = (name: string) => [...record].find(([heading, cell]) => heading.toLowerCase() === name && cell !== "")?.[1];
    return Effect.succeed({ title: under("title") ?? under("topic") ?? under("name") ?? `Item ${index + 1}`, payloadJson: JSON.stringify(inputOf(record)) });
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

/** How an attempt ended: its worker gave it back, or its workflow ended. Only the second can be `ok`, and has what is added here. */
export interface AttemptCompletion extends Omit<WorkerCompleteInput, "ok"> {
  readonly ok: boolean;
  /** The run's result. */
  readonly artifact?: Artifact | undefined;
  /** What the run's workflow returned, for a parent workflow that waits on this run; absent when it did not finish. */
  readonly value?: Schema.Json | undefined;
  readonly signalsGivenUp?: ReadonlyArray<string> | undefined;
  /** What failed the run's workflow, by its name. */
  readonly errorStep?: string | undefined;
  /** What it failed with, when that has a type of its own: a parent workflow catches it by that. */
  readonly errorFailure?: Schema.Json | undefined;
}

export const makeQueueAndonService = (deps: QueueAndonDeps) => {
  const config = deps.getConfig;

  /** Say that a queue keeps failing the same way. It joins the transaction that counted the failure, so that the alert cannot be missed. */
  const raiseAndon = (of: { readonly queueId: string; readonly factoryId: string; readonly runId: string; readonly signature: string; readonly failures: number }) => {
    const { queueId, factoryId, runId, signature, failures } = of;
    const { alerts } = config();
    const alert = {
      title: `Queue "${queueId}" keeps failing the same way`,
      detail: `${failures} failures in a row (${signature}). It runs one at a time until one passes or waits for a person.`,
      fromAddress: alerts.fromAddress,
    };
    const { id: alertId, inserted } = raiseAlert(deps.db.orm, {
      ...alert,
      factoryId,
      runId,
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

        const ts = new Date().toISOString();
        const priority = body.priority ?? "normal";
        const workspaceId = body.workspaceId ?? null;

        const items = body.items.map((item) => ({ ...item, hash: sha256Hex(`${body.factoryId}::${item.title}::${item.payloadJson}`) }));
        const result = yield* inTransaction(deps.db.orm, (tx) => {
          const refusal = factoryRefusal(tx, body.factoryId);
          if (refusal !== undefined) return refuse("bad_request", refusal);
          // The arm a push asks for, if it names one: another arm's run of the same input is other work.
          const { armId: armRef = "auto" } = body;
          const pacing = currentPacing(tx, pacingOf(config()));
          const namedArm = armRef === "auto" || armRef === "default" ? null : resolveRunArm(tx, body.factoryId, armRef, pacing).armId;
          // A named runId is idempotent: the same factory, input and arm again is a duplicate, while any
          // other use of the id refuses the whole batch before anything is written.
          const namedInputs = new Map<string, string>();
          /** The ids of this batch by how a disk that ignores case tells them apart. */
          const byFoldedId = new Map<string, string>();
          const takenIds = new Set<string>();
          for (const item of items) {
            if (item.runId === undefined) continue;
            const named = namedInputs.get(item.runId);
            const existing = findRunInput(tx, item.runId);
            const clashes =
              (named !== undefined && named !== item.hash) ||
              (existing !== undefined &&
                (existing.factory_id !== body.factoryId ||
                  existing.input_sha256 !== item.hash ||
                  (namedArm !== null && existing.arm_id !== namedArm) ||
                  existing.workspace_id !== workspaceId));
            if (clashes) {
              return refuse("conflict", `Run "${item.runId}" already exists with another factory, title, input, arm or workspace; nothing in this batch was queued`);
            }
            const inBatch = byFoldedId.get(item.runId.toLowerCase()) ?? item.runId;
            const twin = existing ? undefined : inBatch === item.runId ? findTwin(tx, item.runId) : inBatch;
            if (twin !== undefined) return refuse("conflict", twinRefusal(item.runId, twin));
            byFoldedId.set(item.runId.toLowerCase(), item.runId);
            namedInputs.set(item.runId, item.hash);
            if (existing !== undefined) takenIds.add(item.runId);
          }

          // Only among the runs of the same workspace: the same input for another is other work.
          const findInput = inputFinder(tx, { factoryId: body.factoryId, armId: namedArm, workspaceId });
          /** The run that has this item already, so that it makes none. */
          const duplicateOf = ({ runId, title, payloadJson, hash }: (typeof items)[number]): string | undefined =>
            runId !== undefined && takenIds.has(runId) ? runId : findInput({ inputSha256: hash, topicHash: computeTopicHash(body.factoryId, title, payloadJson) });
          const misfit = inputMisfit(tx, body.factoryId);
          for (const [index, item] of items.entries()) {
            const why = misfit(parseJsonObject(item.payloadJson));
            if (why !== undefined && duplicateOf(item) === undefined) {
              return refuse("bad_request", `Item ${index + 1} ("${item.title}") ${why}. Nothing in this batch was queued`);
            }
          }

          // A workspace that has spent its month starts nothing (INV-DISPATCH-120). A push of runs that are all here already is still answered.
          const overBudget = items.some((item) => duplicateOf(item) === undefined) ? workspaceStartRefusal(tx, workspaceId, ts) : undefined;
          if (overBudget !== undefined) return overBudget;

          // Only here, because a refusal that is returned keeps what was written before it.
          ensureIntakeQueue(tx, { id: queueId, updatedAt: ts });
          const enqueued: Array<{ readonly runId: string; readonly title: string; readonly runConfigSha256: string; readonly armId: string }> = [];
          const duplicateRunIds: Array<string> = [];

          const nextArm = runArms(tx, body.factoryId, armRef, pacing);
          for (const item of items) {
            const { hash } = item;
            const existing = duplicateOf(item);
            if (existing !== undefined) {
              duplicateRunIds.push(existing);
              continue;
            }
            const runId = item.runId ?? newId("run");
            // The arm's config travels with the run so the worker applies the arm's treatment.
            const { armId, config: armConfig, why } = nextArm();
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
              ...why,
              inputSha256: hash,
              runConfig,
              runConfigSha256,
              config: armConfig,
              payload: parseJsonObject(item.payloadJson),
            });
            insertQueuedRootRun(tx, {
              id: runId,
              factoryId: body.factoryId,
              queueId,
              armId,
              title: item.title,
              inputSha256: hash,
              priority,
              manifestJson: manifest,
              executionTimeoutSec: body.executionTimeoutSec,
              workspaceId,
              createdAt: ts,
            });
            enqueued.push({ runId, title: item.title, runConfigSha256, armId });
          }
          // With the runs, because the disk is waited for once for each transaction: the control plane does nothing else meanwhile.
          const push = { actor: "operator", factoryId: body.factoryId, queueId };
          const events = [
            ...enqueued.map(({ runId, armId, title, runConfigSha256 }) =>
              makeFactoryEventEnvelope({ ...push, eventType: "run_created", runId, payload: { armId, priority, title, runConfigSha256, ...(workspaceId === null ? {} : { workspaceId }) } }),
            ),
            makeFactoryEventEnvelope({
              ...push,
              eventType: "queue_batch_pushed",
              payload: { count: enqueued.length, skippedDuplicates: duplicateRunIds.length },
            }),
          ].map((event) => appendFactoryEvent(tx, event).event);
          return { enqueued, duplicateRunIds, events };
        });
        const skippedDuplicates = result.duplicateRunIds.length;

        for (const event of result.events) deps.instrumentation.announce(event);
        deps.bus.emit("queue.pushed", { queueId, count: result.enqueued.length });
        return { enqueued: result.enqueued.map((e) => e.runId), skippedDuplicates, duplicateRunIds: result.duplicateRunIds };
      }),

    spawnChildWorkflow: (
      parentRunId: string,
      input: ChildWorkflowSpawnInput,
    ): Effect.Effect<SpawnedChildRun, ControlPlaneError> =>
      Effect.gen(function* () {
        if (input.runId !== undefined && !isSafeRunId(input.runId)) {
          return yield* refuse("bad_request", `Invalid child runId "${input.runId}": use ${SAFE_RUN_ID_RULE}`);
        }
        // A workflow may give a child text or a list too, but nothing that would reach it as an empty input.
        if (Option.isNone(decodeJson(input.payloadJson))) {
          return yield* refuse("bad_request", "payloadJson must be JSON that can be read");
        }
        const at = new Date().toISOString();
        const { created, child } = yield* inTransaction(deps.db.orm, (tx) =>
          spawnChildRun(tx, { ...input, parentRunId, at }, childSpawnContext(tx, config(), at)),
        );

        // A repeated spawn created nothing, so there is nothing to announce.
        if (created) yield* announceChildSpawn(deps, child, input.factoryId);
        return child;
      }),

    completeWorkerRun: (
      workerId: string,
      input: AttemptCompletion,
    ): Effect.Effect<{ readonly status: string; readonly andonTriggered: boolean }, ControlPlaneError> =>
      Effect.gen(function* () {
        // Read per completion, so the operator's config.toml (not the built-in defaults) applies.
        const { alerts, retry, adaptiveQueues } = config();
        const andonThreshold = Math.max(1, alerts.andonConsecutiveFailures);
        const ts = new Date().toISOString();
        const { artifact } = input;

        const { status, event, relatedEvents, attemptClosed, andon } = yield* inTransaction(deps.db.orm, (tx) => {
          const run = findRunRow(tx, input.runId);
          if (!run) return refuse("not_found", `Run "${input.runId}" not found`);
          // A run asked to cancel while this attempt ran ends cancelled, whatever it reports (INV-DUR-007).
          const cancelRequest = pendingCancelRequest(tx, input.runId);
          // A failure the worker calls retryable goes back on its queue after the retry backoff
          // while the run has attempts left; any other failure, or the last attempt's, fails it.
          // A worker that was stopped, and could not deregister, hands the run back like one that did.
          const mayRetry = cancelRequest === undefined && !input.ok && input.retryable === true;
          const isReleased = mayRetry && input.errorSignature === SHUTDOWN_SIGNATURE;
          const paid = !input.ok && hadCost(tx, input);
          const { used, made } = attemptsUsed(tx, input.runId, { at: ts, signature: input.errorSignature, paid });
          const retryAt = mayRetry && !isReleased && used < retry.maxAttempts ? nextNotBefore(made, retry, new Date(ts)) : null;
          const nextStatus =
            cancelRequest !== undefined ? "cancelled" : input.ok ? "passed" : isReleased || retryAt !== null ? "queued" : "failed";
          // Of the runs that end here, only one that passed or failed is a trial of its arm. A requeued run
          // has not finished, and a cancelled one was stopped from outside, as was one whose worker stopped or
          // whose spend was refused: each records the attempt's cost only. One that a person rejects at its
          // review is a trial too, which `applyApprovalDecision` counts.
          const failureKind = input.ok ? undefined : completionFailureKind(input.errorSignature);
          const armReward =
            nextStatus === "passed"
              ? rewardForPassing(tx, { runId: input.runId, factoryId: run.factory_id, score: run.rubric_score, endedAt: ts })
              : nextStatus === "failed" && failureKind === "stage"
                ? 0
                : null;
          const transition = transitionRun(tx, {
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
              ...(artifact ? { final_artifact_uri: currentAddress(tx, artifact), final_artifact_sha256: artifact.sha256 } : {}),
              ...(isReleased ? {} : { last_error: input.ok ? null : (input.errorMessage ?? input.errorSignature ?? "stage_failed") }),
              ...(nextStatus === "passed" ? { published_at: ts } : {}),
              arm_reward: armReward,
              ...(retryAt !== null ? { not_before: retryAt } : {}),
            },
            // Only the worker holding a lease that has not expired (the reaper may not have run yet,
            // and the expiry instant belongs to expiry), and only for the claim's attempt.
            where: leaseFence({ workerId, attempt: input.attempt, at: ts }),
            at: ts,
            signalsGivenUp: input.signalsGivenUp,
            // For a child run, what its parent's child_workflow activity records once the run ends.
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
              // The attempt's outcome, and for a failure what failed and whether it may be retried.
              detail: {
                outcome: isReleased ? "released" : nextStatus === "queued" ? "requeued" : nextStatus,
                // A workflow's own end does not say how long its attempt took.
                durationMs: input.durationMs || Date.parse(ts) - Date.parse(attemptStartedAt(tx, input.runId, input.attempt) ?? ts),
                costMillicents: input.costMillicents ?? 0,
                artifactSha256: artifact?.sha256 ?? null,
                errorSignature: input.errorSignature ?? null,
                ...(input.ok
                  ? {}
                  : { errorMessage: input.errorMessage ?? null, retryable: input.retryable ?? false, notBefore: retryAt }),
              },
            },
          });
          // A step may have reported the same cost already, and a paid call happened even when the lease
          // has moved on: it counts once, for an attempt the run has actually reached.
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
            outcome: isReleased ? "released" : nextStatus === "queued" ? "retried" : nextStatus,
            failure:
              retryAt !== null || nextStatus === "failed"
                ? { errorSignature: input.errorSignature, errorMessage: input.errorMessage, errorStep: input.errorStep, ...(paid ? { paid } : {}) }
                : undefined,
            actor: `worker:${workerId}`,
            at: ts,
          });
          // The workflow ran to its end, so no step will read what an operator wrote. One that failed may still, when it is resumed.
          if (input.value !== undefined) closeWaitingMessages(tx, input.runId, ts);
          // After the attempt record, which closing the run's scope would otherwise cancel without its outcome.
          if (cancelRequest !== undefined) closeRunScope(tx, input.runId, ts);

          recordArmTrial(tx, { factoryId: run.factory_id, armId: countedArm(run), armReward, passed: nextStatus === "passed", at: ts });

          // One stopped from outside, or refused its spend, says nothing about how much room there is.
          const isNeverSlowed = run.queue_id === SUPERVISOR_QUEUE_ID;
          const saysHowMuch = !isNeverSlowed && nextStatus !== "cancelled" && (failureKind === undefined || failureKind === "stage");
          const signal =
            adaptiveQueues.enabled && saysHowMuch && !input.ok
              ? overloadSignal(tx, {
                  runId: input.runId,
                  signature: input.errorSignature,
                  message: input.errorMessage,
                  retryable: input.retryable === true,
                })
              : undefined;

          let andon: ReturnType<typeof raiseAndon> | undefined;
          if (input.ok) {
            clearQueueFailures(tx, run.queue_id, ts);
          } else if (nextStatus === "queued" && signal !== undefined) {
            // The queue runs less at once and tries this again. Several runs meet one rate limit together, so
            // counting them would slow the queue to one run before that can help. The last try of each still counts.
          } else if (!isNeverSlowed && nextStatus !== "cancelled" && failureKind !== "aborted" && failureKind !== "budget") {
            // An attempt stopped by a cancellation, a lost lease or a worker restart is not a stage
            // failure, so it never slows the queue. Repeated spend refusals do: each would fail the
            // next run too, and one run at a time keeps the rest of the queue from burning down. A workspace
            // that has used up its budget does not: its queue has the runs of other workspaces too.
            const signature = `${input.stageId}:${input.errorSignature ?? input.errorMessage ?? "unknown"}`;
            const failures = countQueueFailure(tx, { queueId: run.queue_id, signature, at: ts });
            // The queue goes on, one run at a time (queueLimit), so this says it again as the failures go on.
            if (failures % andonThreshold === 0) {
              andon = raiseAndon({ queueId: run.queue_id, factoryId: run.factory_id, runId: input.runId, signature, failures });
            }
          }
          const limitChanged = saysHowMuch
            ? adaptQueueLimit(tx, adaptiveQueues, {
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
            status: nextStatus,
            event: transition.event,
            relatedEvents: [...transition.relatedEvents, ...limitChanged],
            attemptClosed,
            andon,
          };
        });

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
