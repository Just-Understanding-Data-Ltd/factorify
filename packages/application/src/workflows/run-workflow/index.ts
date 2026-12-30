/**
 * Carrying out a typed workflow. The workflow is code on the worker; the journal of what it has done
 * is kept here. A worker holding the run's lease opens the run, reports each step around the work,
 * asks for whatever it waits on, and lets go of the run or finishes it. Every call is one
 * transaction that first checks the lease, so an attempt that lost it can change nothing.
 */
import { Cause, Effect } from "effect";
import type { FactorifyConfig } from "@factorify/config";
import {
  addEntryCost,
  type AttemptFailure,
  attemptsUsed,
  awaitChildAgain,
  childLeftOff,
  CLEAR_RUN_LEASE,
  closeAttempt,
  enterStage,
  entryOutcome,
  type ExternalRef,
  EXTERNAL_REF_CONFLICT,
  type FactoryEventEnvelope,
  factoryCalled,
  findEntry,
  findWorkflowRun,
  finishDueTimers,
  finishedEntries,
  finishEntry,
  noteRunAnswers,
  forgottenValue,
  hadCost,
  holdRunForReview,
  holdsRunLease,
  isTerminalRunStatus,
  journalSize,
  lastSentBack,
  lastVerdict,
  liveEntries,
  madeWith,
  markAwaited,
  noteRetry,
  openReviewGate,
  pendingCancelRequest,
  pinnedWorkflow,
  pinRunManifest,
  planRunReset,
  recordDivergence,
  recordExternalRefs,
  recordRunScore,
  recordRunSpend,
  recordStepOutput,
  recordStepStopped,
  registerSignalWaiter,
  releaseRuns,
  restartEntry,
  runBudgetRefusal,
  type R2S3Config,
  type RunEntryRow,
  runInput,
  type RunSpans,
  runStatus,
  spawnChildRun,
  type SpawnedChildRun,
  startEntry,
  stepStart,
  takeBufferedSignal,
  transitionEvents,
  transitionRun,
  wasCutOff,
  type WorkflowRun,
} from "@domains/factory-runs";
import { someWorkerHas } from "@domains/hosts";
import { clearQueueFailures } from "@domains/queues";
import { recordStepUsage } from "@domains/spend";
import {
  type AskWaitInput,
  type AskWaitReply,
  type EntryOutcome,
  type Feedback,
  type FinishRunInput,
  type FinishRunReply,
  type FinishStepInput,
  type FinishStepReply,
  firstTryOf,
  HUMAN_APPROVAL_SIGNAL,
  isAtReserveSignature,
  isHeldBack,
  isNote,
  type LeaveRunInput,
  type LeaveRunReply,
  MAX_ENTRY_VALUE_CHARS,
  MAX_TIMER_MS,
  type OpenRun,
  type OpenRunInput,
  RESERVE_PAUSE_MS,
  type StartStepInput,
  type StartStepReply,
  stepOfEntry,
  type StopStepInput,
  type StopStepReply,
  turnedDown,
  type Wait,
  whyJournalIsFull,
  WORKSPACE_BUDGET_EXCEEDED,
  workflowKey,
  type WorkflowRef,
} from "@factorify/sdk/protocol";
import type { EventBus } from "../../platform/adapters";
import { storeRunText } from "../artifacts";
import { runSpendCaps } from "../claim-rules";
import { announceExternalRef } from "../announce-external-ref";
import { resetRun } from "../reset-run";
import { approveByRule, judgeReview, ruleOf } from "../review-rule";
import { announceChildSpawn, childSpawnContext } from "../child-spawn";
import type { SqliteDb } from "../../platform/db/sqlite";
import type { Instrumentation } from "../../platform/instrumentation";
import { DAY_MS, inTransaction, newHexId, utcDayStart } from "@factorify/runtime";
import type { QueueAndonService } from "../queues-andon";
import { ControlPlaneError, type WorkerCompleteInput } from "../../platform/schemas";
import { adaptQueueLimit } from "../queue-limit";
import { refuse } from "../../platform/use-case";

const tooLarge = (outcome: EntryOutcome, what: string): ControlPlaneError | undefined => {
  const size = JSON.stringify(outcome.ok ? outcome.value : outcome.error).length;
  return size > MAX_ENTRY_VALUE_CHARS
    ? refuse("payload_too_large", `The value of ${what} is ${size} characters; the most is ${MAX_ENTRY_VALUE_CHARS}. Publish a file instead`)
    : undefined;
};

/** The journal has the step by now, so failing to tell of it must not fail the worker's call. */
const orLog = <A, E>(telling: Effect.Effect<A, E>): Effect.Effect<void> =>
  Effect.asVoid(telling).pipe(Effect.catchCause((cause) => Effect.logWarning("Could not record a step's event or span", Cause.pretty(cause))));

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

  /** Run `body` in one transaction for the worker that holds the run's lease. */
  const leased = <A>(
    workerId: string,
    { runId, attempt }: OpenRunInput,
    body: (run: LeasedRun, at: string) => A | ControlPlaneError,
    /** What still has to be recorded when the lease has moved on, and the event that tells of it. */
    onLost?: (run: LeasedRun, at: string) => FactoryEventEnvelope | undefined,
  ): Effect.Effect<A, ControlPlaneError> =>
    inTransaction(orm, (): { readonly answer: A } | { readonly late: FactoryEventEnvelope | undefined } | ControlPlaneError => {
      const at = new Date().toISOString();
      const found = findWorkflowRun(orm, runId);
      if (!found) return refuse("not_found", `Run "${runId}" not found`);
      const workflow = pinnedWorkflow(found.manifest_json);
      if (!workflow) return refuse("bad_request", `Run "${runId}" does not carry out a workflow`);
      const run = { ...found, runId, attempt, workflow };
      if (!holdsRunLease(orm, { runId, workerId, attempt, at })) return { late: onLost?.(run, at) };
      const answer = body(run, at);
      return answer instanceof ControlPlaneError ? answer : { answer };
    }).pipe(
      Effect.flatMap((ended) => {
        if ("answer" in ended) return Effect.succeed(ended.answer);
        if (ended.late) deps.instrumentation.announce(ended.late);
        return refuse("conflict", `Worker "${workerId}" does not hold an active lease on run "${runId}"`);
      }),
    );

  const open = (workerId: string, input: OpenRunInput): Effect.Effect<OpenRun, ControlPlaneError> =>
    leased(workerId, input, (run): OpenRun => {
      const feedback = feedbackFor(run.runId);
      return {
        workflow: run.workflow,
        title: run.title,
        input: runInput(run.manifest_json),
        arm: madeWith(run.manifest_json).settings,
        armId: run.arm_id,
        ...(run.workspace_id === null ? {} : { workspaceId: run.workspace_id }),
        ...(run.criteria_json === null ? {} : { rubric: run.criteria_json }),
        passMark: run.pass_threshold,
        finished: finishedEntries(liveEntries(orm, run.runId)).map(({ row, outcome }) => ({ name: row.activity_name, kind: row.kind, outcome })),
        ...(feedback ? { feedback } : {}),
      };
    });

  /** What was asked for when the run was last sent back, or sent back to `step`, until that step has finished again. */
  const feedbackFor = (runId: string, step?: string): Feedback | undefined => {
    const first = step === undefined ? undefined : firstTryOf(step);
    // A later try is told what the first was, which has failed by then.
    const isLaterTry = first !== undefined && first !== step && findEntry(orm, runId, first)?.status === "failed";
    const sentBack = lastSentBack(orm, runId, isLaterTry ? first : step);
    if (!sentBack) return undefined;
    const again = isLaterTry ? undefined : findEntry(orm, runId, sentBack.step);
    if (again && again.finished_seq !== null) return undefined;
    const previous = forgottenValue(orm, runId, sentBack.step);
    return { ...sentBack, ...(previous === undefined ? {} : { previous }) };
  };

  /** Why the run may start nothing that its journal does not have yet, if so. */
  const journalFull = (runId: string): ControlPlaneError | undefined => {
    const why = whyJournalIsFull(journalSize(orm, runId));
    return why === undefined ? undefined : refuse("bad_request", `Run "${runId}" ${why}`);
  };

  const startStep = (workerId: string, input: StartStepInput): Effect.Effect<StartStepReply, ControlPlaneError> =>
    Effect.gen(function* () {
      const { runId, attempt, name, kind, insteadOf } = input;
      const { reply, started, diverged } = yield* leased(
        workerId,
        input,
        (run, at): { readonly reply: StartStepReply; readonly started?: LeasedRun; readonly diverged?: FactoryEventEnvelope | undefined } | ControlPlaneError => {
          if (pendingCancelRequest(orm, runId) !== undefined) return { reply: { next: "cancel" } };
          const row = findEntry(orm, runId, name);
          if (row && row.kind !== kind) return refuse("bad_request", `"${name}" is already a ${row.kind} in run "${runId}"`);
          const outcome = row && entryOutcome(row);
          if (outcome) return { reply: { next: "finished", outcome } };
          const full = row ? undefined : journalFull(runId);
          if (full) return full;
          const { spendLimit, unpriced, budgetSpent } = runSpendCaps(orm, run, deps.getConfig(), at);
          // The budget of its workspace is used up: the step fails before it does anything, whatever its worker
          // would have checked, and is not tried again (INV-DISPATCH-122). A resume forgets that, as any failed step.
          // What a step keeps while it is under way is let through, since it buys nothing and may hold what was paid
          // for already, and so is a call that the worker sent again for a step that this attempt has begun.
          if (budgetSpent !== undefined && run.workspace_id !== null && !isNote(name) && row?.attempt !== attempt) {
            const outcome: EntryOutcome = { ok: false, error: { signature: WORKSPACE_BUDGET_EXCEEDED, message: runBudgetRefusal(run.workspace_id, budgetSpent) } };
            enterStage(orm, { runId, stageId: stepOfEntry(name), at });
            finishEntry(orm, row ?? startEntry(orm, { runId, name, kind, attempt, workerId, at }), { outcome, at, attempt, workerId, durationMs: 0 });
            return { reply: { next: "finished", outcome } };
          }
          if (!row) startEntry(orm, { runId, name, kind, attempt, workerId, at });
          else if (row.attempt !== attempt) restartEntry(orm, row, { attempt, workerId, at });
          enterStage(orm, { runId, stageId: stepOfEntry(name), at });
          const feedback = feedbackFor(runId, name);
          // By its times too, for a worker that asks again because it never got the answer.
          const wasLeft = row !== undefined && (row.attempt !== attempt || row.started_at !== row.created_at);
          const reply: StartStepReply = {
            next: "run",
            runSpentMillicents: run.cost_millicents,
            ...(spendLimit ? { spendLimit } : {}),
            ...(unpriced.length > 0 ? { unpriced } : {}),
            ...(wasLeft || wasCutOff(orm, runId, name) ? { startedBefore: true } : {}),
            ...(feedback ? { feedback } : {}),
          };
          // A call the worker sent again starts nothing new.
          if (row?.attempt === attempt) return { reply };
          return { reply, started: run, diverged: row ? undefined : recordDivergence(orm, run, { name, insteadOf, workerId, at }) };
        },
      );
      if (diverged) deps.instrumentation.announce(diverged);
      if (started) {
        yield* deps.instrumentation.emit({
          eventType: "run_stage_started",
          actor: `worker:${workerId}`,
          runId,
          factoryId: started.factory_id,
          queueId: started.queue_id,
          stageId: name,
          workerId,
          payload: stepStart(input),
        }).pipe(orLog);
      }
      return reply;
    });

  /** What an attempt spent on a step counts once, however often and in whichever way it is reported. So does what it used. */
  const spendOn = (
    run: LeasedRun,
    { name, costMillicents, providerId, usage = [] }: Pick<FinishStepInput, "name" | "costMillicents" | "providerId" | "usage">,
    at: string,
  ) => {
    recordStepUsage(orm, { ...run, step: name }, usage, at);
    return recordRunSpend(orm, { ...run, stageId: name, costMillicents, providerId }, at);
  };
  /** Only an attempt that the run reached can have spent or done anything. */
  const isReached = (run: LeasedRun): boolean => run.attempt >= 1 && run.attempt <= run.attempts;

  const finishStep = (workerId: string, input: FinishStepInput): Effect.Effect<FinishStepReply, ControlPlaneError> =>
    Effect.gen(function* () {
      const { runId, attempt, name, kind, artifact, score, blockers, agents, refs = [] } = input;
      const { reply, reported, published = [] } = yield* leased(
        workerId,
        input,
        (run, at): { readonly reply: FinishStepReply; readonly reported?: LeasedRun; readonly published?: ReadonlyArray<ExternalRef> } | ControlPlaneError => {
          // Whatever becomes of the result, the money is gone: record it first, once.
          const newlySpent = spendOn(run, input, at);
          const row = findEntry(orm, runId, name);
          if (!row || row.kind !== kind) return refuse("bad_request", `Step "${name}" of run "${runId}" was not started`);
          if (newlySpent) addEntryCost(orm, row, input.costMillicents ?? 0);
          const earlier = entryOutcome(row);
          if (earlier) return { reply: { next: "continue", outcome: earlier } };
          const oversize = tooLarge(input.outcome, `step "${name}"`);
          if (oversize) return oversize;
          if (!input.outcome.ok && input.retryable === true) {
            const { signature } = input.outcome.error;
            const paid = hadCost(orm, { runId, attempt, stageId: name });
            const { used } = attemptsUsed(orm, runId, { at, signature, paid });
            // The step would buy again what it had paid for before the cap refused it, so that uses up a try.
            const mayRetry = (isHeldBack(signature) && !paid) || used < deps.getConfig().retry.maxAttempts;
            if (mayRetry) return { reply: { next: "retry" }, ...(noteRetry(orm, row, at) ? { reported: run } : {}) };
          }
          const made = input.outcome.ok ? recordExternalRefs(orm, refs, { runId, factoryId: run.factory_id, stepName: name, at }) : [];
          // No refusal, after which the worker would do the step again, and so publish it all again.
          const outcome: EntryOutcome = made instanceof ControlPlaneError ? { ok: false, error: { signature: EXTERNAL_REF_CONFLICT, message: made.message } } : input.outcome;
          finishEntry(orm, row, { outcome, at, attempt, workerId, durationMs: input.durationMs, score, blockers, artifact, agents });
          if (agents?.length) noteRunAnswers(orm, runId, at);
          if (artifact) recordStepOutput(orm, { runId, ...artifact }, at);
          if (outcome.ok && kind === "eval" && score !== undefined) recordRunScore(orm, { runId, score, blockers: blockers ?? 0, at });
          return { reply: { next: "continue", outcome }, reported: run, published: made instanceof ControlPlaneError ? [] : made };
        },
        (run, at) => {
          // The lease has moved on, and the money is gone. A note that takes back part of an estimate is not saved, so the
          // attempt that has the run now takes it back.
          if (isReached(run)) spendOn(run, { ...input, costMillicents: Math.max(0, input.costMillicents ?? 0) }, at);
          return undefined;
        },
      );
      if (reported) yield* reportStep(workerId, reply.next === "continue" ? { ...input, outcome: reply.outcome } : input, reported);
      yield* Effect.forEach(published, (ref) => announceExternalRef(deps, ref, workerId).pipe(orLog));
      return reply;
    });

  /** A step was stopped before it ended: it keeps no outcome, but what it had cost counts, and how long it had run is told. */
  const stopStep = (workerId: string, input: StopStepInput): Effect.Effect<StopStepReply, ControlPlaneError> =>
    Effect.gen(function* () {
      const { recorded, event } = yield* leased(
        workerId,
        input,
        (run, at) => {
          const recorded = spendOn(run, input, at);
          const row = findEntry(orm, input.runId, input.name);
          if (!row) return refuse("bad_request", `Step "${input.name}" of run "${input.runId}" was not started`);
          if (recorded) addEntryCost(orm, row, input.costMillicents);
          return { recorded, event: recordStepStopped(orm, run, input, { workerId, at }) };
        },
        (run, at) => {
          if (!isReached(run)) return undefined;
          spendOn(run, input, at);
          return recordStepStopped(orm, run, input, { workerId, at });
        },
      );
      if (event) deps.instrumentation.announce(event);
      return { recorded };
    });

  /** Announce a step that was carried out, and keep its span. */
  const reportStep = (workerId: string, input: FinishStepInput, run: LeasedRun): Effect.Effect<void> =>
    Effect.gen(function* () {
      const { runId, name, kind, outcome, sessionId, durationMs, costMillicents, providerId, artifact, score, blockers, parts = [] } = input;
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
          attempt: input.attempt,
          ok: outcome.ok,
          durationMs,
          costMillicents: costMillicents ?? 0,
          rubricScore: score ?? null,
          ...(blockers === undefined ? {} : { blockers }),
          ...(artifact ? { artifactUri: artifact.uri, artifactSha256: artifact.sha256 } : {}),
          ...(outcome.ok ? {} : { errorSignature: outcome.error.signature }),
        },
      }).pipe(orLog);
      const ofStep = yield* deps.runSpans.record({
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
      }).pipe(Effect.catchCause((cause) => Effect.as(Effect.logWarning("Could not record a step's event or span", Cause.pretty(cause)), undefined)));
      if (ofStep === undefined) return;
      // Each part of the step that it told of, as a span of its own under that of the step.
      yield* Effect.forEach(parts, (part) =>
        deps.runSpans.record({
          runId,
          stageId: name,
          stageKind: part.kind,
          status: part.ok ? "ok" : "error",
          workerId,
          durationMs: part.durationMs,
          parentSpanId: ofStep.span_id,
          metadata: {
            ...(part.name === undefined ? {} : { name: part.name }),
            ...(part.waitedMs === undefined ? {} : { waitedMs: part.waitedMs }),
            ...(part.cached === true ? { cached: 1 } : {}),
            ...(part.attempt === undefined ? {} : { attempt: part.attempt }),
            ...(part.program === undefined ? {} : { program: part.program }),
            ...(part.model === undefined ? {} : { model: part.model }),
            ...(part.errorSignature === undefined ? {} : { errorSignature: part.errorSignature }),
          },
        }),
      ).pipe(orLog);
    });

  /**
   * The child that a resumed run goes on with (INV-DUR-059). One that has ended is resumed, so what it did and paid for
   * stands, and one that passed since gives its value again. None when there is none, or it cannot go on. The events tell what
   * became of it either way.
   */
  const goOnWithChild = (
    runId: string,
    wait: Extract<Wait, { readonly kind: "child" }>,
    at: string,
  ): { readonly childRunId?: string; readonly events: ReadonlyArray<FactoryEventEnvelope> } => {
    const childRunId = childLeftOff(orm, runId, wait);
    const child = childRunId === undefined ? undefined : findWorkflowRun(orm, childRunId);
    if (childRunId === undefined || !child) return { events: [] };
    const actor = `run:${runId}`;
    // It was to end with its parent and its worker has yet to stop it. That attempt ends now, or its end would be the parent's answer.
    const events = pendingCancelRequest(orm, childRunId)
      ? releaseRuns(orm, { held: { runId: childRunId }, kind: "release", actor, retry: deps.getConfig().retry, now: new Date(at) }).events
      : [];
    if (!isTerminalRunStatus(runStatus(orm, childRunId))) return { childRunId, events };
    const versionOf = (manifestJson: string) => {
      const workflow = pinnedWorkflow(manifestJson);
      return workflow ? workflowKey(workflow) : "";
    };
    const version = versionOf(child.manifest_json);
    // A new child of the same version would wait for a worker just as long.
    if (version !== versionOf(pinRunManifest(orm, wait.factoryId, "{}")) && !someWorkerHas(orm, version)) return { events };
    const planned = planRunReset(orm, { runId: childRunId, invalidateDownstream: true });
    const reset = planned.ok ? resetRun(orm, planned.plan, { mode: "resume", actor, at }) : undefined;
    return reset === undefined || "code" in reset ? { events } : { childRunId, events: [...events, ...reset] };
  };

  /** Start a wait: set the timer, start the child run, or let the factory's rule approve the review. */
  const startWait = (
    run: LeasedRun,
    workerId: string,
    asked: Wait,
    at: string,
  ): { readonly child?: SpawnedChildRun; readonly events?: ReadonlyArray<FactoryEventEnvelope> } | ControlPlaneError => {
    const { runId, attempt } = run;
    const full = journalFull(runId);
    if (full) return full;
    const wait = asked.kind === "child" ? { ...asked, factoryId: factoryCalled(orm, asked.factoryId) } : asked;
    const entry = { runId, name: wait.name, kind: wait.kind, attempt, workerId, at, wait };
    switch (wait.kind) {
      case "review": {
        const row = startEntry(orm, entry);
        const { passed, reason: note } = judgeReview(orm, run);
        return passed ? { events: approveByRule(orm, row, { run, note, at }) } : {};
      }
      case "timer": {
        if (!(wait.durationMs >= 0 && wait.durationMs <= MAX_TIMER_MS)) {
          return refuse("bad_request", `Timer "${wait.name}" lasts ${wait.durationMs} ms; use 0 to ${MAX_TIMER_MS}`);
        }
        startEntry(orm, { ...entry, wakeAt: new Date(Date.parse(at) + wait.durationMs).toISOString() });
        return {};
      }
      case "signal": {
        if (wait.name === HUMAN_APPROVAL_SIGNAL) return refuse("bad_request", `"${wait.name}" is how a review is decided. Give the signal another name`);
        const row = startEntry(orm, entry);
        const { taken, events } = takeBufferedSignal(orm, row, at);
        if (!taken) registerSignalWaiter(orm, row, at);
        return { events };
      }
      case "child": {
        const { childRunId: left, events } = goOnWithChild(runId, wait, at);
        if (left !== undefined) {
          startEntry(orm, { ...entry, childRunId: left });
          awaitChildAgain(orm, { runId, stageId: wait.name, factoryId: wait.factoryId, childRunId: left, inputJson: JSON.stringify(wait.input), at });
          return { events };
        }
        // Otherwise a child of its own for each start, so a step that is done again does not get the old child back.
        const childRunId = newHexId("run");
        const spawned = spawnChildRun(
          orm,
          {
            parentRunId: runId,
            parentStageId: wait.name,
            factoryId: wait.factoryId,
            runId: childRunId,
            armId: wait.armId,
            workspaceId: wait.workspaceId,
            title: wait.title,
            payloadJson: JSON.stringify(wait.input),
            parentClosePolicy: wait.parentClosePolicy,
            at,
          },
          childSpawnContext(orm, deps.getConfig(), at),
        );
        if (spawned instanceof ControlPlaneError) {
          // The budget of the workspace has a name of its own, which whoever started the run can act on.
          const signature = spawned.code === "budget_exceeded" ? WORKSPACE_BUDGET_EXCEEDED : "child_refused";
          finishEntry(orm, startEntry(orm, entry), { outcome: { ok: false, error: { signature, message: spawned.message } }, at });
          return { events };
        }
        startEntry(orm, { ...entry, childRunId });
        return { child: spawned.child, events };
      }
    }
  };

  /** A wait's outcome, once it has one. A timer may be due since it was last looked at. */
  const readWait = (row: RunEntryRow, at: string): EntryOutcome | undefined => {
    const outcome = entryOutcome(row);
    if (outcome) return outcome;
    if (row.kind !== "timer") return undefined;
    finishDueTimers(orm, row.run_id, at);
    const now = findEntry(orm, row.run_id, row.activity_name);
    return now && entryOutcome(now);
  };

  const askWait = (workerId: string, input: AskWaitInput): Effect.Effect<AskWaitReply, ControlPlaneError> =>
    Effect.gen(function* () {
      const { runId, wait, insteadOf } = input;
      const { reply, child, events = [] } = yield* leased(
        workerId,
        input,
        (run, at): { readonly reply: AskWaitReply; readonly child?: SpawnedChildRun; readonly events?: ReadonlyArray<FactoryEventEnvelope> } | ControlPlaneError => {
          if (pendingCancelRequest(orm, runId) !== undefined) return { reply: { state: "cancelled" } };
          const asked = findEntry(orm, runId, wait.name);
          if (asked && asked.kind !== wait.kind) return refuse("bad_request", `"${wait.name}" is already a ${asked.kind} in run "${runId}"`);
          const started = asked ? {} : startWait(run, workerId, wait, at);
          if (started instanceof ControlPlaneError) return started;
          const row = asked ?? findEntry(orm, runId, wait.name);
          const outcome = row && readWait(row, at);
          const diverged = asked ? undefined : recordDivergence(orm, run, { name: wait.name, insteadOf, workerId, at });
          return { ...started, events: [...(started.events ?? []), ...(diverged ? [diverged] : [])], reply: outcome ? { state: "ready", outcome } : { state: "waiting" } };
        },
      );
      for (const event of events) deps.instrumentation.announce(event);
      if (child && wait.kind === "child") yield* announceChildSpawn(deps, child, wait.factoryId);
      return reply;
    });

  const leave = (workerId: string, input: LeaveRunInput): Effect.Effect<LeaveRunReply, ControlPlaneError> =>
    Effect.gen(function* () {
      const { runId, attempt, because } = input;
      const decision = yield* leased(workerId, input, (run, at): LeaveDecision | ControlPlaneError => {
        const stageId = because.reason === "waiting" ? stepOfEntry(because.names[0] ?? run.current_stage) : because.step;
        // An attempt that ends the run, or that failed, ends as any completed attempt does.
        if (pendingCancelRequest(orm, runId) !== undefined) {
          return { complete: { runId, attempt, stageId, ok: false, durationMs: 0, errorSignature: "cancelled" } };
        }
        const isHeld = because.reason === "retry" && isHeldBack(because.error.signature);
        if (because.reason === "retry" && !isHeld) {
          const { signature: errorSignature, message: errorMessage } = because.error;
          return { complete: { runId, attempt, stageId, ok: false, retryable: true, durationMs: 0, errorSignature, errorMessage } };
        }
        // Most of a run's work is often done before its review, so slow steps count here too. Nothing else does:
        // an attempt that only got as far as a wait is no proof that there is room.
        const close = (outcome: "suspended" | "handed_on" | "retried", failure?: AttemptFailure) => [
          closeAttempt(orm, {
            runId,
            factoryId: run.factory_id,
            queueId: run.queue_id,
            stageId,
            attempt,
            workerId,
            outcome,
            failure,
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
        const requeue = (
          reason: string,
          needs: string | null,
          more: { readonly not_before?: string; readonly last_error?: string } = {},
          /** Why it was let go. It uses up a try when it was paid for. */
          failure?: AttemptFailure,
        ): LeaveDecision => {
          const queued = transitionRun(orm, {
            runId,
            from: ["running"],
            to: "queued",
            kind: "release",
            actor: `worker:${workerId}`,
            reason,
            set: { ...CLEAR_RUN_LEASE, current_stage: stageId, not_before: null, required_capabilities: needs, ...more },
            at,
            event: { stageId, workerId },
          });
          return { status: "queued", events: [...transitionEvents(queued), ...close(failure?.paid ? "retried" : "handed_on", failure)], reviews: [] };
        };
        if (because.reason === "retry") {
          const { signature: errorSignature, message: errorMessage } = because.error;
          const paid = hadCost(orm, { runId, attempt, stageId });
          if (isAtReserveSignature(errorSignature)) {
            const again = new Date(Date.parse(at) + RESERVE_PAUSE_MS).toISOString();
            return requeue("provider_at_reserve", null, { last_error: errorMessage, not_before: again }, { errorSignature, errorMessage, paid });
          }
          // The claim holds the run while the cap is spent, and lets it go on when a person raises it. When a
          // little is left, too little for this call, only the day after the one it was refused on helps.
          const { spendLimit: left } = runSpendCaps(orm, run, deps.getConfig(), at);
          const isSpent = left !== undefined && left.millicents <= run.cost_millicents;
          const refusedOn = utcDayStart(new Date(findEntry(orm, runId, stageId)?.started_at ?? at));
          const nextDay = new Date(Date.parse(refusedOn) + DAY_MS).toISOString();
          return requeue(
            "spend_cap_reached",
            null,
            { last_error: errorMessage, ...(isSpent ? {} : { not_before: nextDay }) },
            paid ? { errorSignature, errorMessage, paid } : undefined,
          );
        }

        const waits: Array<RunEntryRow> = [];
        for (const name of new Set(because.reason === "waiting" ? because.names : because.waits)) {
          const row = findEntry(orm, runId, name);
          if (!row || row.kind === "step" || row.kind === "eval") return refuse("bad_request", `Run "${runId}" does not wait for "${name}"`);
          waits.push(row);
        }
        // Looked at again here: an answer that came after the worker asked must not be slept through.
        const answered = waits.filter((row) => readWait(row, at) !== undefined);
        if (answered.length > 0) return requeue("wait_answered", null);
        if (because.reason === "elsewhere") {
          return requeue("step_needs_another_worker", because.needs.length > 0 ? JSON.stringify(because.needs) : null);
        }
        if (waits.length === 0) return refuse("bad_request", `Name what run "${runId}" waits for`);

        markAwaited(orm, runId, because.names);
        const [review, ...otherReviews] = waits.filter((row) => row.kind === "review");
        if (!review) {
          const asleep = transitionRun(orm, {
            runId,
            from: ["running"],
            to: "sleeping",
            kind: "sleep",
            actor: `worker:${workerId}`,
            // It has got over what an earlier attempt failed with, or it would not have come to a wait.
            set: { ...CLEAR_RUN_LEASE, current_stage: stageId, last_error: null },
            at,
            event: { stageId, workerId },
          });
          return { status: "sleeping", events: [...transitionEvents(asleep), ...close("suspended")], reviews: [] };
        }
        const { reason } = judgeReview(orm, run);
        const held = holdRunForReview(orm, runId, review.activity_name, at);
        // Its queue may be slowed because of runs that failed. This one has made something that a person can judge.
        clearQueueFailures(orm, run.queue_id, at);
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
      const { run, verdict } = yield* leased(
        workerId,
        input,
        (leasedRun) =>
          tooLarge(outcome, `run "${runId}"`) ?? {
            run: leasedRun,
            verdict: lastVerdict(liveEntries(orm, runId)),
          },
      );
      const down = turnedDown(ruleOf(run), verdict);
      const failure = outcome.ok ? down : outcome.error;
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
              outputType: typeof value === "string" ? (run.output_type ?? "text/markdown") : "application/json",
            }));
      const { status } = yield* deps.queueAndon.completeWorkerRun(workerId, {
        runId,
        attempt,
        stageId: outcome.ok && verdict && down ? verdict.name : run.current_stage,
        ok: failure === undefined,
        durationMs: 0,
        ...(failure ? { errorSignature: failure.signature, errorMessage: failure.message } : {}),
        artifact,
        signalsGivenUp: input.signalsGivenUp,
        ...(outcome.ok ? { value: outcome.value } : { errorStep: outcome.error.step, errorFailure: outcome.error.failure }),
      });
      return { status };
    });

  return { open, startStep, finishStep, stopStep, askWait, leave, finish };
};

export type RunWorkflow = ReturnType<typeof makeRunWorkflow>;
