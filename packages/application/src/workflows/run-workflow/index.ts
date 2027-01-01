/**
 * Carrying out a typed workflow. The workflow is code on the worker; the journal of what it has done
 * is kept here. A worker holding the run's lease opens the run, reports each step around the work,
 * asks for whatever it waits on, and lets go of the run or finishes it. Every call is one
 * transaction that first checks the lease, so an attempt that lost it can change nothing.
 */
import { Effect } from "effect";
import {
  type AttemptFailure,
  CLEAR_RUN_LEASE,
  closeAttempt,
  type FactoryEventEnvelope,
  findEntry,
  finishedEntries,
  hadCost,
  holdRunForReview,
  lastVerdict,
  liveEntries,
  madeWith,
  markAwaited,
  openReviewGate,
  pendingCancelRequest,
  type RunEntryRow,
  runInput,
  transitionEvents,
  transitionRun,
} from "@domains/factory-runs";
import { clearQueueFailures } from "@domains/queues";
import {
  type EntryOutcome,
  type FinishRunInput,
  type FinishRunReply,
  isAtReserveSignature,
  isHeldBack,
  type LeaveRunInput,
  type LeaveRunReply,
  type OpenRun,
  type OpenRunInput,
  RESERVE_PAUSE_MS,
  stepOfEntry,
  turnedDown,
} from "@factorify/sdk/protocol";
import { DAY_MS, utcDayStart } from "@factorify/runtime";
import { type ControlPlaneError, type WorkerCompleteInput } from "../../platform/schemas";
import { refuse } from "../../platform/use-case";
import { storeRunText } from "../artifacts";
import { runSpendCaps } from "../claim-rules";
import { adaptQueueLimit } from "../queue-limit";
import { judgeReview, ruleOf } from "../review-rule";
import { type LeasedRun, makeRunWorkflowContext, type RunWorkflowContext, type RunWorkflowDeps, tooLarge } from "./shared";
import { makeStepHandlers } from "./steps";
import { makeWaitHandlers } from "./waits";

/** What a call decided when it does not end the attempt itself: an attempt's end goes through its completion. */
type LeaveDecision =
  | { readonly status: string; readonly events: ReadonlyArray<FactoryEventEnvelope>; readonly reviews: ReadonlyArray<string> }
  | { readonly complete: WorkerCompleteInput };

const decideLeave = (
  ctx: RunWorkflowContext,
  readWait: (row: RunEntryRow, at: string) => EntryOutcome | undefined,
  workerId: string,
  input: LeaveRunInput,
) => {
  const { orm, deps } = ctx;
  const { runId, attempt, because } = input;
  return (run: LeasedRun, at: string): LeaveDecision | ControlPlaneError => {
    const stageId = because.reason === "waiting" ? stepOfEntry(because.names[0] ?? run.current_stage) : because.step;
    if (pendingCancelRequest(orm, runId) !== undefined) {
      return { complete: { runId, attempt, stageId, ok: false, durationMs: 0, errorSignature: "cancelled" } };
    }
    const isHeld = because.reason === "retry" && isHeldBack(because.error.signature);
    if (because.reason === "retry" && !isHeld) {
      const { signature: errorSignature, message: errorMessage } = because.error;
      return { complete: { runId, attempt, stageId, ok: false, retryable: true, durationMs: 0, errorSignature, errorMessage } };
    }
    const close = (outcome: "suspended" | "handed_on" | "retried", failure?: AttemptFailure) => [
      closeAttempt(orm, { runId, factoryId: run.factory_id, queueId: run.queue_id, stageId, attempt, workerId, outcome, failure, actor: `worker:${workerId}`, at }),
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
    if (waits.some((row) => readWait(row, at) !== undefined)) return requeue("wait_answered", null);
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
        set: { ...CLEAR_RUN_LEASE, current_stage: stageId, last_error: null },
        at,
        event: { stageId, workerId },
      });
      return { status: "sleeping", events: [...transitionEvents(asleep), ...close("suspended")], reviews: [] };
    }
    const { reason } = judgeReview(orm, run);
    const held = holdRunForReview(orm, runId, review.activity_name, at);
    clearQueueFailures(orm, run.queue_id, at);
    const reviews = [review, ...otherReviews].map((row) => row.activity_name);
    for (const gateId of reviews) openReviewGate(orm, { runId, factoryId: run.factory_id, gateId, reason, at });
    return { status: "waiting-human-review", events: [...transitionEvents(held), ...close("suspended")], reviews };
  };
};

export const makeRunWorkflow = (deps: RunWorkflowDeps) => {
  const ctx = makeRunWorkflowContext(deps);
  const { orm, leased, feedbackFor } = ctx;
  const { startStep, finishStep, stopStep } = makeStepHandlers(ctx);
  const { askWait, readWait } = makeWaitHandlers(ctx);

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

  const leave = (workerId: string, input: LeaveRunInput): Effect.Effect<LeaveRunReply, ControlPlaneError> =>
    Effect.gen(function* () {
      const decision = yield* leased(workerId, input, decideLeave(ctx, readWait, workerId, input));
      if ("complete" in decision) {
        const { status } = yield* deps.queueAndon.completeWorkerRun(workerId, decision.complete);
        return { status };
      }
      for (const event of decision.events) deps.instrumentation.announce(event);
      for (const stageId of decision.reviews) {
        yield* deps.instrumentation.emit({ eventType: "approval_requested", actor: `worker:${workerId}`, runId: input.runId, stageId, workerId });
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
