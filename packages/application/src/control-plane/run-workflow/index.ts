/**
 * Carrying out a typed workflow. The workflow is code on the worker; the journal of what it has done
 * is kept here. A worker holding the run's lease opens the run, reports each step around the work,
 * asks for whatever it waits on, and lets go of the run or finishes it. Every call is one
 * transaction that first checks the lease, so an attempt that lost it can change nothing.
 */
import { Effect, Option, Schema } from "effect";
import type { FactorifyConfig } from "@factorify/config";
import { evaluateApprovalGate } from "@factorify/factories";
import {
  addEntryCost,
  attemptsUsed,
  checkExternalRefConflicts,
  CLEAR_RUN_LEASE,
  closeAttempt,
  enterStage,
  entryOutcome,
  type ExternalRef,
  factoryPassMark,
  type FactoryEventEnvelope,
  findEntry,
  findWorkflowRun,
  finishDueTimer,
  finishedEntries,
  finishEntry,
  forgottenValue,
  holdRunForReview,
  holdsRunLease,
  lastSentBack,
  lastVerdict,
  liveEntries,
  markAwaited,
  openReviewGate,
  pendingCancelRequest,
  pinnedWorkflow,
  recordAutoApproval,
  recordExternalRef,
  recordRunScore,
  recordRunSpend,
  recordStepOutput,
  registerSignalWaiter,
  restartEntry,
  type RunEntryRow,
  type RunSpans,
  spawnChildRun,
  type SpawnedChildRun,
  startEntry,
  takeBufferedSignal,
  transitionEvents,
  transitionRun,
  type WorkflowRun,
} from "@factorify/factory-runs";
import {
  type AskWaitInput,
  type AskWaitReply,
  type EntryOutcome,
  type Feedback,
  type FinishRunInput,
  type FinishRunReply,
  type FinishStepInput,
  type FinishStepReply,
  type LeaveRunInput,
  type LeaveRunReply,
  MAX_ENTRY_VALUE_CHARS,
  type OpenRun,
  type OpenRunInput,
  type StartStepInput,
  type StartStepReply,
  stepOfEntry,
  type StopStepInput,
  type StopStepReply,
  type Wait,
  type WorkflowRef,
} from "@factorify/sdk/protocol";
import type { EventBus, R2S3Config } from "../adapters";
import { storeRunText } from "../artifacts";
import { announceChildSpawn, childSpawnContext } from "../child-spawn";
import type { SqliteDb } from "../db/sqlite";
import type { Instrumentation } from "../instrumentation";
import { decodeJson, isJsonObject, newHexId } from "@factorify/runtime";
import type { QueueAndonService } from "../queues-andon";
import { ControlPlaneError, type WorkerCompleteInput } from "../schemas";
import { adaptQueueLimit } from "../queue-limit";
import { fromDomainError, refuse } from "../use-case";

/** A timer past this is a mistake, and its wake time would no longer compare as text. */
const MAX_TIMER_MS = 10 * 365 * 86_400_000;

const decodeManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      config: Schema.optional(Schema.Json),
      payload: Schema.optional(Schema.Json),
      payloadJson: Schema.optional(Schema.String),
    }),
  ),
);

/** A run's input. A child run also keeps the text it was given, because its payload holds objects only. */
const inputOf = (manifest: Option.Option.Value<ReturnType<typeof decodeManifest>> | undefined): Schema.Json =>
  Option.getOrElse(decodeJson(manifest?.payloadJson), () => manifest?.payload ?? {});

const tooLarge = (outcome: EntryOutcome, what: string): ControlPlaneError | undefined => {
  const size = JSON.stringify(outcome.ok ? outcome.value : outcome.error).length;
  return size > MAX_ENTRY_VALUE_CHARS
    ? refuse("payload_too_large", `The value of ${what} is ${size} characters; the most is ${MAX_ENTRY_VALUE_CHARS}. Publish a file instead`)
    : undefined;
};

type LeasedRun = WorkflowRun & { readonly runId: string; readonly attempt: number; readonly workflow: WorkflowRef };

/** What a call decided when it does not end the attempt itself: an attempt's end goes through its completion. */
type LeaveDecision =
  | { readonly status: string; readonly events: ReadonlyArray<FactoryEventEnvelope>; readonly reviews: ReadonlyArray<string> }
  | { readonly complete: WorkerCompleteInput };

interface RunWorkflowDeps {
  readonly db: SqliteDb;
  readonly instrumentation: Instrumentation;
  readonly bus: EventBus;
  readonly queueAndon: QueueAndonService;
  readonly runSpans: RunSpans;
  readonly getConfig: () => FactorifyConfig;
  readonly artifactsRoot: string;
  readonly r2Config?: R2S3Config | undefined;
}

export const makeRunWorkflow = (deps: RunWorkflowDeps) => {
  const { orm } = deps.db;

  /**
   * Run `body` in one transaction for the worker that holds the run's lease. `body` returns a refusal
   * instead of failing with it, so what it wrote before refusing is kept.
   */
  const leased = <A>(
    workerId: string,
    { runId, attempt }: OpenRunInput,
    body: (run: LeasedRun, at: string) => A | ControlPlaneError,
    /** What still has to be recorded when the lease has moved on. */
    onLost?: (run: LeasedRun, at: string) => void,
  ): Effect.Effect<A, ControlPlaneError> =>
    deps.db
      .withImmediateTx(() => {
        const at = new Date().toISOString();
        const found = findWorkflowRun(orm, runId);
        if (!found) return refuse("not_found", `Run "${runId}" not found`);
        const workflow = pinnedWorkflow(found.manifest_json);
        if (!workflow) return refuse("bad_request", `Run "${runId}" does not carry out a workflow`);
        const run = { ...found, runId, attempt, workflow };
        if (holdsRunLease(orm, { runId, workerId, attempt, at })) return body(run, at);
        onLost?.(run, at);
        return refuse("conflict", `Worker "${workerId}" does not hold an active lease on run "${runId}"`);
      })
      .pipe(Effect.flatMap((result) => (result instanceof ControlPlaneError ? Effect.fail(result) : Effect.succeed(result))));

  const open = (workerId: string, input: OpenRunInput): Effect.Effect<OpenRun, ControlPlaneError> =>
    leased(workerId, input, (run): OpenRun => {
      const manifest = Option.getOrUndefined(decodeManifest(run.manifest_json));
      const feedback = feedbackFor(run.runId);
      return {
        workflow: run.workflow,
        title: run.title,
        input: inputOf(manifest),
        arm: isJsonObject(manifest?.config) ? manifest.config : {},
        ...(run.criteria_json === null ? {} : { rubric: run.criteria_json }),
        passMark: factoryPassMark(orm, run.factory_id),
        finished: finishedEntries(liveEntries(orm, run.runId)).map(({ row, outcome }) => ({ name: row.activity_name, kind: row.kind, outcome })),
        ...(feedback ? { feedback } : {}),
      };
    });

  /** What was asked for when the run was last sent back, until the step it went back to has finished again. */
  const feedbackFor = (runId: string): Feedback | undefined => {
    const sentBack = lastSentBack(orm, runId);
    if (!sentBack) return undefined;
    const again = findEntry(orm, runId, sentBack.step);
    if (again && again.finished_seq !== null) return undefined;
    const previous = forgottenValue(orm, runId, sentBack.step);
    return { ...sentBack, ...(previous === undefined ? {} : { previous }) };
  };

  const startStep = (workerId: string, input: StartStepInput): Effect.Effect<StartStepReply, ControlPlaneError> =>
    Effect.gen(function* () {
      const { runId, attempt, name, kind } = input;
      const { reply, started } = yield* leased(
        workerId,
        input,
        (run, at): { readonly reply: StartStepReply; readonly started?: LeasedRun } | ControlPlaneError => {
          if (pendingCancelRequest(orm, runId) !== undefined) return { reply: { next: "cancel" } };
          const row = findEntry(orm, runId, name);
          if (row && row.kind !== kind) return refuse("bad_request", `"${name}" is already a ${row.kind} in run "${runId}"`);
          const outcome = row && entryOutcome(row);
          if (outcome) return { reply: { next: "finished", outcome } };
          if (row) restartEntry(orm, row, { attempt, workerId, at });
          else startEntry(orm, { runId, name, kind, attempt, workerId, at });
          enterStage(orm, { runId, stageId: stepOfEntry(name), at });
          const reply = { next: "run", runSpentMillicents: run.cost_millicents } as const;
          // A call the worker sent again starts nothing new.
          return row?.attempt === attempt ? { reply } : { reply, started: run };
        },
      );
      if (started) {
        yield* deps.instrumentation.emit({
          eventType: "run_stage_started",
          actor: `worker:${workerId}`,
          runId,
          factoryId: started.factory_id,
          queueId: started.queue_id,
          stageId: name,
          workerId,
          payload: { kind, attempt },
        });
      }
      return reply;
    });

  /** What an attempt spent on a step counts once, however often and in whichever way it is reported. */
  const spendOn = (run: LeasedRun, { name, costMillicents, providerId }: Pick<FinishStepInput, "name" | "costMillicents" | "providerId">, at: string) =>
    recordRunSpend(orm, { ...run, stageId: name, costMillicents, providerId }, at);
  /** The lease has moved on, and the money is gone. Only an attempt the run reached can have spent anything. */
  const spendOnLost = (input: StopStepInput | FinishStepInput) => (run: LeasedRun, at: string) => {
    if (input.attempt >= 1 && input.attempt <= run.attempts) spendOn(run, input, at);
  };

  const finishStep = (workerId: string, input: FinishStepInput): Effect.Effect<FinishStepReply, ControlPlaneError> =>
    Effect.gen(function* () {
      const { runId, attempt, name, kind, outcome, artifact, score, blockers, agents, refs } = input;
      const { reply, reported, createdRefs } = yield* leased(
        workerId,
        input,
        (
          run,
          at,
        ): { readonly reply: FinishStepReply; readonly reported?: LeasedRun; readonly createdRefs?: ReadonlyArray<ExternalRef> } | ControlPlaneError => {
          // Whatever becomes of the result, the money is gone: record it first, once.
          const newlySpent = spendOn(run, input, at);
          const row = findEntry(orm, runId, name);
          if (!row || row.kind !== kind) return refuse("bad_request", `Step "${name}" of run "${runId}" was not started`);
          if (newlySpent) addEntryCost(orm, row, input.costMillicents ?? 0);
          const earlier = entryOutcome(row);
          if (earlier) return { reply: { next: "continue", outcome: earlier } };
          const oversize = tooLarge(outcome, `step "${name}"`);
          if (oversize) return oversize;
          if (!outcome.ok && input.retryable === true) {
            const used = attemptsUsed(orm, runId);
            if (used < deps.getConfig().retry.maxAttempts) return { reply: { next: "retry" }, reported: run };
          }
          if (outcome.ok && refs && refs.length > 0) {
            const conflict = checkExternalRefConflicts(orm, runId, refs);
            if (conflict) return refuse(conflict.code, conflict.message);
          }
          finishEntry(orm, row, { outcome, at, attempt, workerId, durationMs: input.durationMs, score, blockers, artifact, agents });
          if (artifact) recordStepOutput(orm, { runId, ...artifact }, at);
          if (outcome.ok && kind === "eval" && score !== undefined) recordRunScore(orm, { runId, score, blockers: blockers ?? 0, at });
          const savedRefs: Array<ExternalRef> = [];
          if (outcome.ok && refs && refs.length > 0) {
            for (const ref of refs) {
              const recorded = recordExternalRef(orm, {
                runId,
                factoryId: run.factory_id,
                stepName: name,
                system: ref.system,
                kind: ref.kind,
                externalId: ref.externalId,
                url: ref.url,
                publishedAt: ref.publishedAt,
                at,
              });
              if (!recorded.ok) return refuse(recorded.code, recorded.message);
              if (recorded.created) savedRefs.push(recorded.ref);
            }
          }
          return {
            reply: { next: "continue", outcome },
            reported: run,
            ...(savedRefs.length > 0 ? { createdRefs: savedRefs } : {}),
          };
        },
        spendOnLost(input),
      );
      if (reported) {
        yield* reportStep(workerId, input, reported);
        for (const ref of createdRefs ?? []) {
          yield* deps.instrumentation.emit({
            eventType: "external_ref_recorded",
            actor: `worker:${workerId}`,
            runId,
            factoryId: reported.factory_id,
            stageId: name,
            workerId,
            payload: { refId: ref.id, system: ref.system, kind: ref.kind, externalId: ref.external_id, publishedAt: ref.published_at },
          });
        }
      }
      return reply;
    });

  /** A step was stopped before it ended: it keeps no outcome, but what it had cost counts. */
  const stopStep = (workerId: string, input: StopStepInput): Effect.Effect<StopStepReply, ControlPlaneError> =>
    leased(
      workerId,
      input,
      (run, at) => {
        const recorded = spendOn(run, input, at);
        const row = findEntry(orm, input.runId, input.name);
        if (!row) return refuse("bad_request", `Step "${input.name}" of run "${input.runId}" was not started`);
        if (recorded) addEntryCost(orm, row, input.costMillicents);
        return { recorded };
      },
      spendOnLost(input),
    );

  /** Announce a step that was carried out, and keep its span. */
  const reportStep = (workerId: string, input: FinishStepInput, run: LeasedRun): Effect.Effect<void, ControlPlaneError> =>
    Effect.gen(function* () {
      const { runId, name, kind, outcome, sessionId, durationMs, costMillicents, providerId, artifact, score, blockers } = input;
      yield* deps.instrumentation.emit({
        eventType: "run_stage_completed",
        actor: `worker:${workerId}`,
        runId,
        factoryId: run.factory_id,
        queueId: run.queue_id,
        stageId: name,
        workerId,
        ...(sessionId ? { sessionId } : {}),
        payload: {
          ok: outcome.ok,
          durationMs,
          costMillicents: costMillicents ?? 0,
          rubricScore: score ?? null,
          ...(blockers === undefined ? {} : { blockers }),
          ...(artifact ? { artifactUri: artifact.uri, artifactSha256: artifact.sha256 } : {}),
          ...(outcome.ok ? {} : { errorSignature: outcome.error.signature }),
        },
      });
      yield* deps.runSpans
        .record({
          runId,
          stageId: name,
          stageKind: kind,
          status: outcome.ok ? "ok" : "error",
          workerId,
          sessionId,
          durationMs,
          costMillicents,
          metadata: {
            ...(providerId ? { providerId } : {}),
            ...(score === undefined ? {} : { rubricScore0to100: score }),
            ...(outcome.ok ? {} : { errorSignature: outcome.error.signature }),
          },
        })
        .pipe(Effect.mapError(fromDomainError));
    });

  /** Let the factory's rule judge a review. The reason it gives is what a reviewer reads when it does not pass. */
  const judgeReview = (run: LeasedRun) => {
    const verdict = lastVerdict(liveEntries(orm, run.runId));
    return evaluateApprovalGate(
      {
        mode: run.approval_mode === "auto_approve" ? "auto_approve" : "needs_human_approve",
        autoApproveIf: {
          // The factory's own minimum always counts; the pass mark only for work that something scored.
          minRubricScore: run.auto_approve_min_score ?? (verdict ? factoryPassMark(orm, run.factory_id) : undefined),
          maxBlockers: 0,
        },
      },
      { rubricScore0to100: verdict?.score, blockerCount: verdict?.blockers ?? 0 },
    );
  };

  /** Start a wait: set the timer, start the child run, or let the factory's rule approve the review. */
  const startWait = (run: LeasedRun, workerId: string, wait: Wait, at: string): { readonly child?: SpawnedChildRun } | ControlPlaneError => {
    const { runId, attempt } = run;
    const entry = { runId, name: wait.name, kind: wait.kind, attempt, workerId, at, wait };
    switch (wait.kind) {
      case "review": {
        const row = startEntry(orm, entry);
        const gate = judgeReview(run);
        if (gate.action === "auto_approved") {
          recordAutoApproval(orm, { runId, factoryId: run.factory_id, gateId: wait.name, reason: gate.reason, at });
          finishEntry(orm, row, { outcome: { ok: true, value: { by: "system:auto_approve", note: gate.reason, automatic: true } }, at });
        }
        return {};
      }
      case "timer": {
        if (!(wait.durationMs >= 0 && wait.durationMs <= MAX_TIMER_MS)) {
          return refuse("bad_request", `Timer "${wait.name}" lasts ${wait.durationMs} ms; use 0 to ${MAX_TIMER_MS}`);
        }
        startEntry(orm, { ...entry, wakeAt: new Date(Date.parse(at) + wait.durationMs).toISOString() });
        return {};
      }
      case "signal": {
        const row = startEntry(orm, entry);
        if (!takeBufferedSignal(orm, row, at)) registerSignalWaiter(orm, row, at);
        return {};
      }
      case "child": {
        // A child of its own for each start, so a step that is done again does not get the old child back.
        const childRunId = newHexId("run");
        const row = startEntry(orm, { ...entry, childRunId });
        const refused = (message: string) => {
          finishEntry(orm, row, { outcome: { ok: false, error: { signature: "child_refused", message } }, at });
          return {};
        };
        const spawned = spawnChildRun(
          orm,
          {
            parentRunId: runId,
            parentStageId: wait.name,
            factoryId: wait.factoryId,
            runId: childRunId,
            armId: wait.armId,
            title: wait.title,
            payloadJson: JSON.stringify(wait.input),
            at,
          },
          childSpawnContext(orm, deps.getConfig().runs, at),
        );
        return spawned.ok ? { child: spawned.child } : refused(spawned.message);
      }
    }
  };

  /** A wait's outcome, once it has one. A timer may be due, or a signal have come, since it was last looked at. */
  const readWait = (row: RunEntryRow, at: string): EntryOutcome | undefined => {
    const outcome = entryOutcome(row);
    if (outcome) return outcome;
    const answered = (row.kind === "timer" && finishDueTimer(orm, row, at)) || (row.kind === "signal" && takeBufferedSignal(orm, row, at));
    const now = answered ? findEntry(orm, row.run_id, row.activity_name) : undefined;
    return now && entryOutcome(now);
  };

  const askWait = (workerId: string, input: AskWaitInput): Effect.Effect<AskWaitReply, ControlPlaneError> =>
    Effect.gen(function* () {
      const { runId, wait } = input;
      const { reply, child } = yield* leased(
        workerId,
        input,
        (run, at): { readonly reply: AskWaitReply; readonly child?: SpawnedChildRun | undefined } | ControlPlaneError => {
          const asked = findEntry(orm, runId, wait.name);
          if (asked && asked.kind !== wait.kind) return refuse("bad_request", `"${wait.name}" is already a ${asked.kind} in run "${runId}"`);
          const started = asked ? {} : startWait(run, workerId, wait, at);
          if (started instanceof ControlPlaneError) return started;
          const row = asked ?? findEntry(orm, runId, wait.name);
          const outcome = row && readWait(row, at);
          return { reply: outcome ? { state: "ready", outcome } : { state: "waiting" }, child: started.child };
        },
      );
      if (child && wait.kind === "child") yield* announceChildSpawn(deps, child, wait.factoryId);
      return reply;
    });

  const leave = (workerId: string, input: LeaveRunInput): Effect.Effect<LeaveRunReply, ControlPlaneError> =>
    Effect.gen(function* () {
      const { runId, attempt, because } = input;
      const decision = yield* leased(workerId, input, (run, at): LeaveDecision | ControlPlaneError => {
        const stageId = because.reason === "waiting" ? (because.names[0] ?? run.current_stage) : because.step;
        // An attempt that ends the run, or that failed, ends as any completed attempt does.
        if (pendingCancelRequest(orm, runId) !== undefined) {
          return { complete: { runId, attempt, stageId, ok: false, durationMs: 0, errorSignature: "cancelled" } };
        }
        if (because.reason === "retry") {
          const { signature: errorSignature, message: errorMessage } = because.error;
          return { complete: { runId, attempt, stageId, ok: false, retryable: true, durationMs: 0, errorSignature, errorMessage } };
        }
        // Most of a run's work is often done before its review, so slow steps count here too. Nothing else does:
        // an attempt that only got as far as a wait is no proof that there is room.
        const close = (outcome: "suspended" | "handed_on") => [
          closeAttempt(orm, {
            runId,
            factoryId: run.factory_id,
            queueId: run.queue_id,
            stageId,
            attempt,
            workerId,
            outcome,
            actor: `worker:${workerId}`,
            at,
          }),
          ...adaptQueueLimit(orm, deps.getConfig().adaptiveQueues, {
            runId,
            attempt,
            factoryId: run.factory_id,
            armId: run.arm_id,
            queueId: run.queue_id,
            workerId,
            at,
            ended: "let_go",
          }),
        ];
        const requeue = (reason: string, needs: string | null): LeaveDecision => {
          const queued = transitionRun(orm, {
            runId,
            from: ["running"],
            to: "queued",
            kind: "release",
            actor: `worker:${workerId}`,
            reason,
            set: { ...CLEAR_RUN_LEASE, current_stage: stageId, not_before: null, required_capabilities: needs },
            at,
            event: { stageId, workerId },
          });
          return { status: "queued", events: [...transitionEvents(queued), ...close("handed_on")], reviews: [] };
        };
        if (because.reason === "elsewhere") {
          return requeue("step_needs_another_worker", because.needs.length > 0 ? JSON.stringify(because.needs) : null);
        }

        const waits: Array<RunEntryRow> = [];
        for (const name of new Set(because.names)) {
          const row = findEntry(orm, runId, name);
          if (!row || row.kind === "step" || row.kind === "eval") return refuse("bad_request", `Run "${runId}" does not wait for "${name}"`);
          waits.push(row);
        }
        if (waits.length === 0) return refuse("bad_request", `Name what run "${runId}" waits for`);
        // Looked at again here: an answer that came after the worker asked must not be slept through.
        const answered = waits.filter((row) => readWait(row, at) !== undefined);
        if (answered.length > 0) return requeue("wait_answered", null);

        markAwaited(orm, runId, because.names);
        const [review, ...otherReviews] = waits.filter((row) => row.kind === "review");
        if (!review) {
          const asleep = transitionRun(orm, {
            runId,
            from: ["running"],
            to: "sleeping",
            kind: "sleep",
            actor: `worker:${workerId}`,
            set: { ...CLEAR_RUN_LEASE, current_stage: stageId },
            at,
            event: { stageId, workerId },
          });
          return { status: "sleeping", events: [...transitionEvents(asleep), ...close("suspended")], reviews: [] };
        }
        const { reason } = judgeReview(run);
        const held = holdRunForReview(orm, runId, review.activity_name, at);
        const reviews = [review, ...otherReviews].map((row) => row.activity_name);
        for (const gateId of reviews) openReviewGate(orm, { runId, factoryId: run.factory_id, gateId, reason, at });
        return { status: "waiting-human-review", events: [...transitionEvents(held), ...close("suspended")], reviews };
      });
      if ("complete" in decision) {
        const { status } = yield* deps.queueAndon.completeWorkerRun(workerId, decision.complete);
        return { status };
      }
      for (const event of decision.events) deps.instrumentation.announce(event);
      for (const stageId of decision.reviews) {
        yield* deps.instrumentation.emit({ eventType: "approval_requested", actor: `worker:${workerId}`, runId, stageId, workerId });
      }
      return { status: decision.status };
    });

  const finish = (workerId: string, input: FinishRunInput): Effect.Effect<FinishRunReply, ControlPlaneError> =>
    Effect.gen(function* () {
      const { runId, attempt, outcome } = input;
      const { run, verdict, passMark } = yield* leased(
        workerId,
        input,
        (leasedRun) =>
          tooLarge(outcome, `run "${runId}"`) ?? {
            run: leasedRun,
            verdict: lastVerdict(liveEntries(orm, runId)),
            passMark: factoryPassMark(orm, leasedRun.factory_id),
          },
      );
      const turnedDown = verdict !== undefined && !verdict.approvedSince && (verdict.score < passMark || verdict.blockers > 0);
      const failure = !outcome.ok
        ? outcome.error
        : turnedDown
          ? {
              signature: "below_pass_mark",
              message: `"${verdict.name}" scored ${verdict.score} with ${verdict.blockers} blockers; the pass mark is ${passMark} with none`,
            }
          : undefined;
      const value = outcome.ok ? outcome.value : null;
      // Work a judge turned down is kept too, so a person can look at it and overrule the judge.
      const artifact =
        input.artifact ??
        (value === null
          ? undefined
          : yield* storeRunText(deps, {
              runId,
              attempt,
              name: run.workflow.name,
              text: typeof value === "string" ? value : JSON.stringify(value),
              json: typeof value !== "string" || run.output_type === "application/json",
            }));
      const { status } = yield* deps.queueAndon.completeWorkerRun(
        workerId,
        {
          runId,
          attempt,
          stageId: outcome.ok && turnedDown ? verdict.name : run.current_stage,
          ok: failure === undefined,
          durationMs: 0,
          ...(artifact
            ? { artifactUri: artifact.uri, artifactSha256: artifact.sha256, artifactMimeType: artifact.mimeType, artifactBytes: artifact.bytes }
            : {}),
          ...(failure ? { errorSignature: failure.signature, errorMessage: failure.message } : {}),
        },
        outcome.ok ? { value: outcome.value } : {},
      );
      return { status };
    });

  return { open, startStep, finishStep, stopStep, askWait, leave, finish };
};

export type RunWorkflow = ReturnType<typeof makeRunWorkflow>;
