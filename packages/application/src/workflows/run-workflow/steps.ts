/** Step lifecycle handlers (`startStep`, `finishStep`, `stopStep`) for typed workflows. */
import { Cause, Effect } from "effect";
import {
  addEntryCost,
  attemptsUsed,
  enterStage,
  entryOutcome,
  type ExternalRef,
  EXTERNAL_REF_CONFLICT,
  type FactoryEventEnvelope,
  findEntry,
  finishEntry,
  hadCost,
  noteRetry,
  noteRunAnswers,
  pendingCancelRequest,
  recordDivergence,
  recordExternalRefs,
  recordRunScore,
  recordStepOutput,
  recordStepStopped,
  restartEntry,
  runBudgetRefusal,
  startEntry,
  stepStart,
  wasCutOff,
} from "@domains/factory-runs";
import {
  type EntryOutcome,
  type FinishStepInput,
  type FinishStepReply,
  isHeldBack,
  isNote,
  type StartStepInput,
  type StartStepReply,
  stepOfEntry,
  type StopStepInput,
  type StopStepReply,
  WORKSPACE_BUDGET_EXCEEDED,
} from "@factorify/sdk/protocol";
import { ControlPlaneError } from "../../platform/schemas";
import { refuse } from "../../platform/use-case";
import { announceExternalRef } from "../announce-external-ref";
import { runSpendCaps } from "../claim-rules";
import { isReached, type LeasedRun, orLog, type RunWorkflowContext, tooLarge } from "./shared";

export const makeStepHandlers = (ctx: RunWorkflowContext) => {
  const { orm, deps, leased, feedbackFor, journalFull, spendOn } = ctx;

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
          if (budgetSpent !== undefined && run.workspace_id !== null && !isNote(name) && row?.attempt !== attempt) {
            const budgetOutcome: EntryOutcome = { ok: false, error: { signature: WORKSPACE_BUDGET_EXCEEDED, message: runBudgetRefusal(run.workspace_id, budgetSpent) } };
            enterStage(orm, { runId, stageId: stepOfEntry(name), at });
            finishEntry(orm, row ?? startEntry(orm, { runId, name, kind, attempt, workerId, at }), { outcome: budgetOutcome, at, attempt, workerId, durationMs: 0 });
            return { reply: { next: "finished", outcome: budgetOutcome } };
          }
          if (!row) startEntry(orm, { runId, name, kind, attempt, workerId, at });
          else if (row.attempt !== attempt) restartEntry(orm, row, { attempt, workerId, at });
          enterStage(orm, { runId, stageId: stepOfEntry(name), at });
          const feedback = feedbackFor(runId, name);
          const wasLeft = row !== undefined && (row.attempt !== attempt || row.started_at !== row.created_at);
          const nextReply: StartStepReply = {
            next: "run",
            runSpentMillicents: run.cost_millicents,
            ...(spendLimit ? { spendLimit } : {}),
            ...(unpriced.length > 0 ? { unpriced } : {}),
            ...(wasLeft || wasCutOff(orm, runId, name) ? { startedBefore: true } : {}),
            ...(feedback ? { feedback } : {}),
          };
          if (row?.attempt === attempt) return { reply: nextReply };
          return { reply: nextReply, started: run, diverged: row ? undefined : recordDivergence(orm, run, { name, insteadOf, workerId, at }) };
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

  const finishStep = (workerId: string, input: FinishStepInput): Effect.Effect<FinishStepReply, ControlPlaneError> =>
    Effect.gen(function* () {
      const { runId, attempt, name, kind, artifact, score, blockers, agents, refs = [] } = input;
      const { reply, reported, published = [] } = yield* leased(
        workerId,
        input,
        (run, at): { readonly reply: FinishStepReply; readonly reported?: LeasedRun; readonly published?: ReadonlyArray<ExternalRef> } | ControlPlaneError => {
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
            const mayRetry = (isHeldBack(signature) && !paid) || used < deps.getConfig().retry.maxAttempts;
            if (mayRetry) return { reply: { next: "retry" }, ...(noteRetry(orm, row, at) ? { reported: run } : {}) };
          }
          const made = input.outcome.ok ? recordExternalRefs(orm, refs, { runId, factoryId: run.factory_id, stepName: name, at }) : [];
          const outcome: EntryOutcome = made instanceof ControlPlaneError ? { ok: false, error: { signature: EXTERNAL_REF_CONFLICT, message: made.message } } : input.outcome;
          finishEntry(orm, row, { outcome, at, attempt, workerId, durationMs: input.durationMs, score, blockers, artifact, agents });
          if (agents?.length) noteRunAnswers(orm, runId, at);
          if (artifact) recordStepOutput(orm, { runId, ...artifact }, at);
          if (outcome.ok && kind === "eval" && score !== undefined) recordRunScore(orm, { runId, score, blockers: blockers ?? 0, at });
          return { reply: { next: "continue", outcome }, reported: run, published: made instanceof ControlPlaneError ? [] : made };
        },
        (run, at) => {
          if (isReached(run)) spendOn(run, { ...input, costMillicents: Math.max(0, input.costMillicents ?? 0) }, at);
          return undefined;
        },
      );
      if (reported) yield* reportStep(workerId, reply.next === "continue" ? { ...input, outcome: reply.outcome } : input, reported);
      yield* Effect.forEach(published, (ref) => announceExternalRef(deps, ref, workerId).pipe(orLog));
      return reply;
    });

  const stopStep = (workerId: string, input: StopStepInput): Effect.Effect<StopStepReply, ControlPlaneError> =>
    Effect.gen(function* () {
      const { recorded, event } = yield* leased(
        workerId,
        input,
        (run, at) => {
          const isNew = spendOn(run, input, at);
          const row = findEntry(orm, input.runId, input.name);
          if (!row) return refuse("bad_request", `Step "${input.name}" of run "${input.runId}" was not started`);
          if (isNew) addEntryCost(orm, row, input.costMillicents);
          return { recorded: isNew, event: recordStepStopped(orm, run, input, { workerId, at }) };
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

  return { startStep, finishStep, stopStep };
};
