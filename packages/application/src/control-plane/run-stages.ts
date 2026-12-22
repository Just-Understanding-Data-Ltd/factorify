/**
 * Taking a planned run through its stages. A worker holding the run's lease reports the stage it
 * finished, if any, and is told what to do next. One transaction saves the stage (its result, cost,
 * score and file) and moves the run on, so a crash repeats at most the stage that was under way.
 *
 * The run ends when no stage is left: with the file, or else the text, that its last working stage
 * made. Eval and human-review stages judge that work; they are never the run's result.
 */
import { Effect, Option, Schema } from "effect";
import {
  capabilitiesWithRoom,
  evaluateApprovalGate,
  isReviewStage,
  type PlannedStage,
  runStagePlan,
  type StageInput,
  type StageResult,
  StageResultSchema,
  workerCanRunStage,
  type WorkStage,
} from "@tx-agent-kit/factories";
import {
  CLEAR_RUN_LEASE,
  closeAttempt,
  enterStage,
  factoryPassMark,
  type FactoryEventEnvelope,
  findPlannedRun,
  finishedStages,
  forgetStageResults,
  forgottenResult,
  holdsRunLease,
  lastRewind,
  pendingCancelRequest,
  type PlannedRun,
  recordAutoApproval,
  recordRework,
  recordRunScore,
  recordRunSpend,
  recordStageDone,
  recordStageOutput,
  reworksUsed,
  suspendForReview,
  transitionEvents,
  transitionRun,
} from "@tx-agent-kit/factory-runs";
import { workerClaimProfile } from "@tx-agent-kit/hosts";
import { storeRunText } from "./artifacts";
import type { R2S3Config } from "./adapters";
import type { SqliteDb } from "./db/sqlite";
import type { Instrumentation } from "./instrumentation";
import type { QueueAndonService } from "./queues-andon";
import { ControlPlaneError, type WorkerAdvanceInput } from "./schemas";

/** How often a check sends a run back when its factory does not say. */
const DEFAULT_REWORKS = 2;

/** What the worker does next with the run it holds. */
export type NextStep =
  /** Run this stage, then report it. `runSpentMillicents` is what the run has cost so far. */
  | { readonly next: "stage"; readonly stage: WorkStage; readonly input: StageInput; readonly runSpentMillicents: number }
  /** The run is off this worker: it waits for a reviewer, for a worker with the capabilities and the room its next stage needs, or to rework what a check turned down. */
  | { readonly next: "released"; readonly reason: "review" | "capabilities" | "rework"; readonly stageId: string }
  /** The run's cancellation was requested: report the attempt as cancelled. */
  | { readonly next: "cancel" }
  /** No stage is left and the run ended with this status. */
  | { readonly next: "done"; readonly status: string }
  /** The run cannot be carried out as its factory describes it: fail it with this message. */
  | { readonly next: "invalid"; readonly message: string };

const decodeResult = Schema.decodeUnknownOption(Schema.fromJsonString(StageResultSchema));
const decodeSettings = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ config: Schema.optional(Schema.Json), payload: Schema.optional(Schema.Json) })),
);
const isJsonObject = Schema.is(Schema.JsonObject);
const objectOrEmpty = (value: Schema.Json | undefined): Schema.JsonObject => (isJsonObject(value) ? value : {});

/** The last verdict on the run's work, and whether a reviewer or the approval rule has accepted it since. */
const verdictOf = (stages: ReadonlyArray<PlannedStage>, results: ReadonlyArray<StageResult>) => {
  let verdict: { readonly stageId: string; readonly score: number; readonly blockers: number; readonly approvedSince: boolean } | undefined;
  for (const stage of stages) {
    const result = results.find((candidate) => candidate.stageId === stage.id);
    if (result === undefined) continue;
    if (result.score !== undefined) {
      verdict = { stageId: stage.id, score: result.score, blockers: result.blockers ?? 0, approvedSince: false };
    } else if (verdict && isReviewStage(stage)) {
      verdict = { ...verdict, approvedSince: true };
    }
  }
  return verdict;
};

/** The run's result: what its last stage that made something, rather than judged it, left behind. */
const finalResult = (stages: ReadonlyArray<PlannedStage>, results: ReadonlyArray<StageResult>): StageResult | undefined => {
  const making = stages.filter((stage) => !isReviewStage(stage) && stage.kind !== "eval").at(-1);
  return making && results.find((result) => result.stageId === making.id);
};

/** Whether a verdict turns the work down. */
const turnedDown = (verdict: { readonly score?: number | undefined; readonly blockers?: number | undefined }, passMark: number): boolean =>
  verdict.score !== undefined && (verdict.score < passMark || (verdict.blockers ?? 0) > 0);

type Decision =
  | { readonly kind: "refused"; readonly code: "not_found" | "conflict" | "bad_request"; readonly message: string }
  | { readonly kind: "step"; readonly step: Exclude<NextStep, { readonly next: "done" }> }
  | {
      readonly kind: "finish";
      readonly run: PlannedRun;
      readonly stages: ReadonlyArray<PlannedStage>;
      readonly results: ReadonlyArray<StageResult>;
      readonly passMark: number;
    };

export interface RunStagesDeps {
  readonly db: SqliteDb;
  readonly instrumentation: Instrumentation;
  readonly queueAndon: QueueAndonService;
  readonly artifactsRoot: string;
  readonly r2Config?: R2S3Config | undefined;
}

export const makeRunStages = (deps: RunStagesDeps) => {
  const { orm } = deps.db;

  const resultsOf = (runId: string): ReadonlyArray<StageResult> =>
    finishedStages(orm, runId).flatMap(({ resultJson }) => Option.toArray(decodeResult(resultJson)));

  const inputFor = (runId: string, run: PlannedRun, stageId: string, results: ReadonlyArray<StageResult>): StageInput => {
    const settings = Option.getOrUndefined(decodeSettings(run.manifest_json));
    const rewind = lastRewind(orm, runId);
    // The reviewer's note is for the stage the run went back to; the later ones see its new work.
    const asked = rewind?.toStage === stageId ? rewind.note : undefined;
    const forgotten = asked === undefined ? undefined : forgottenResult(orm, runId, stageId);
    const previous = forgotten === undefined ? undefined : Option.getOrUndefined(decodeResult(forgotten))?.output;
    return {
      runId,
      title: run.title,
      input: objectOrEmpty(settings?.payload),
      arm: objectOrEmpty(settings?.config),
      results,
      ...(run.criteria_json === null ? {} : { rubric: run.criteria_json }),
      ...(asked ? { review: asked } : {}),
      ...(previous === undefined ? {} : { previous }),
    };
  };

  /** Save a finished stage. A stage already saved keeps its first result. */
  const saveStage = (
    run: PlannedRun,
    { runId, attempt, finished }: WorkerAdvanceInput & { readonly finished: NonNullable<WorkerAdvanceInput["finished"]> },
    at: string,
  ): boolean => {
    const { stageId, output, artifact, score, blockers } = finished;
    const resultJson = JSON.stringify({ stageId, output, artifact, score, blockers } satisfies StageResultFields);
    if (!recordStageDone(orm, { runId, stageId, resultJson, at })) return false;
    recordRunSpend(orm, { ...run, runId, attempt, stageId, costMillicents: finished.costMillicents, providerId: finished.providerId }, at);
    if (artifact) recordStageOutput(orm, { runId, ...artifact }, at);
    if (score !== undefined) {
      recordRunScore(orm, { runId, score, blockers: blockers ?? 0, at });
    }
    return true;
  };

  /** Take the run to its next stage, through any review that approves itself. */
  const moveOn = (
    run: PlannedRun,
    workerId: string,
    { runId, attempt, available }: WorkerAdvanceInput,
    stages: ReadonlyArray<PlannedStage>,
    at: string,
  ): { readonly decision: Decision; readonly events: ReadonlyArray<FactoryEventEnvelope> } => {
    const step = (next: Exclude<NextStep, { readonly next: "done" }>, events: ReadonlyArray<FactoryEventEnvelope> = []) => ({
      decision: { kind: "step" as const, step: next },
      events,
    });
    const release = (stageId: string, outcome: "suspended" | "handed_on") =>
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
      });
    if (pendingCancelRequest(orm, runId) !== undefined) return step({ next: "cancel" });

    /** Put the run back in the queue at a stage another attempt will do. */
    const handOn = (stageId: string, why: "capabilities" | "rework", reason: string) => {
      const handedOn = transitionRun(orm, {
        runId,
        from: ["running"],
        to: "queued",
        kind: "release",
        actor: `worker:${workerId}`,
        reason,
        set: { ...CLEAR_RUN_LEASE, current_stage: stageId, not_before: null },
        at,
        event: { stageId, workerId },
      });
      return step({ next: "released", reason: why, stageId }, [...transitionEvents(handedOn), release(stageId, "handed_on")]);
    };
    const passMark = factoryPassMark(orm, run.factory_id);
    const finishNow = (): { readonly decision: Decision; readonly events: ReadonlyArray<FactoryEventEnvelope> } => ({
      decision: { kind: "finish", run, stages, results: resultsOf(runId), passMark },
      events: [],
    });
    const done = new Set(finishedStages(orm, runId).map(({ stageId }) => stageId));
    for (const stage of stages) {
      const results = resultsOf(runId);
      if (done.has(stage.id)) {
        const rework = isReviewStage(stage) ? undefined : stage.rework;
        const verdict = results.find((result) => result.stageId === stage.id);
        if (!rework || !verdict || !turnedDown(verdict, passMark)) continue;
        if (reworksUsed(orm, runId, stage.id) >= (rework.times ?? DEFAULT_REWORKS)) return finishNow();
        recordRework(orm, { runId, factoryId: run.factory_id, gateId: stage.id, note: verdict.output, toStage: rework.to, at });
        forgetStageResults(orm, runId, stages.slice(stages.findIndex(({ id }) => id === rework.to)).map(({ id }) => id), at);
        return handOn(rework.to, "rework", "check_turned_down");
      }
      if (isReviewStage(stage)) {
        const verdict = verdictOf(stages, results);
        const gate = evaluateApprovalGate(
          {
            mode: run.approval_mode === "auto_approve" ? "auto_approve" : "needs_human_approve",
            // The factory's own minimum always counts; the pass mark only for work that something scored.
            autoApproveIf: { minRubricScore: run.auto_approve_min_score ?? (verdict ? passMark : undefined), maxBlockers: 0 },
          },
          // Every stage before this one ended without an error, or the run would not be here.
          { rubricScore0to100: verdict?.score, blockerCount: verdict?.blockers ?? 0, deterministicPassed: true },
        );
        const review = { runId, factoryId: run.factory_id, gateId: stage.id, reason: gate.reason, at };
        if (gate.action === "auto_approved") {
          recordAutoApproval(orm, review);
          recordStageDone(orm, { runId, stageId: stage.id, resultJson: JSON.stringify({ stageId: stage.id, output: gate.reason }), at });
          continue;
        }
        const held = suspendForReview(orm, review);
        if (!held.ok) return { decision: { kind: "refused", code: "conflict", message: `Run "${runId}" is ${held.currentStatus ?? "missing"}` }, events: [] };
        return step({ next: "released", reason: "review", stageId: stage.id }, [...held.events, release(stage.id, "suspended")]);
      }
      const capabilities = capabilitiesWithRoom(workerClaimProfile(orm, workerId)?.capabilities ?? [], available);
      if (!workerCanRunStage(capabilities, stage.capabilities ?? [])) {
        return handOn(stage.id, "capabilities", "stage_needs_another_worker");
      }
      enterStage(orm, { runId, stageId: stage.id, at });
      return step({
        next: "stage",
        stage,
        input: inputFor(runId, run, stage.id, results),
        runSpentMillicents: findPlannedRun(orm, runId)?.cost_millicents ?? run.cost_millicents,
      });
    }
    return finishNow();
  };

  const decide = (workerId: string, input: WorkerAdvanceInput) =>
    deps.db.withImmediateTx(() => {
      const at = new Date().toISOString();
      const { runId, attempt, finished } = input;
      const refused = (code: "not_found" | "conflict" | "bad_request", message: string) => ({
        decision: { kind: "refused" as const, code, message },
        saved: undefined,
        events: [],
      });
      const run = findPlannedRun(orm, runId);
      if (!run) return refused("not_found", `Run "${runId}" not found`);
      const plan = runStagePlan(run.manifest_json);
      if (plan.kind === "none") return refused("bad_request", `Run "${runId}" has no stage plan`);
      if (!holdsRunLease(orm, { runId, workerId, attempt, at })) {
        // The stage's result is lost with the lease, but what it cost was spent: record it once.
        if (finished && attempt >= 1 && attempt <= run.attempts) {
          recordRunSpend(
            orm,
            { ...run, runId, attempt, stageId: finished.stageId, costMillicents: finished.costMillicents, providerId: finished.providerId },
            at,
          );
        }
        return refused("conflict", `Worker "${workerId}" does not hold an active lease on run "${runId}"`);
      }
      if (plan.kind === "invalid") {
        return { decision: { kind: "step" as const, step: { next: "invalid" as const, message: plan.message } }, saved: undefined, events: [] };
      }
      if (finished) {
        const done = new Set(finishedStages(orm, runId).map(({ stageId }) => stageId));
        const due = plan.stages.find((stage) => !done.has(stage.id));
        if (!done.has(finished.stageId) && (!due || due.id !== finished.stageId || isReviewStage(due))) {
          return refused("bad_request", `Stage "${finished.stageId}" is not the one run "${runId}" is at (${due?.id ?? "none is left"})`);
        }
      }
      const saved = finished && saveStage(run, { ...input, finished }, at) ? { run, finished } : undefined;
      return { ...moveOn(run, workerId, input, plan.stages, at), saved };
    });

  /** End a run whose every stage is done: publish its result, and pass it unless its last verdict was a fail nobody overruled. */
  const finish = (
    workerId: string,
    { runId, attempt }: WorkerAdvanceInput,
    { run, stages, results, passMark }: Extract<Decision, { readonly kind: "finish" }>,
  ): Effect.Effect<NextStep, ControlPlaneError> =>
    Effect.gen(function* () {
      const result = finalResult(stages, results);
      const verdict = verdictOf(stages, results);
      const failed = verdict !== undefined && !verdict.approvedSince && turnedDown(verdict, passMark);
      const artifact =
        result?.artifact ??
        (result &&
          (yield* storeRunText(deps, { runId, attempt, name: result.stageId, text: result.output, json: run.output_type === "application/json" })));
      const { status } = yield* deps.queueAndon.completeWorkerRun(
        workerId,
        {
          runId,
          attempt,
          stageId: failed ? verdict.stageId : (stages.at(-1)?.id ?? ""),
          ok: !failed,
          durationMs: 0,
          ...(verdict ? { rubricScore0to100: verdict.score, blockerCount: verdict.blockers } : {}),
          ...(artifact ? { artifactUri: artifact.uri, artifactSha256: artifact.sha256, artifactMimeType: artifact.mimeType, artifactBytes: artifact.bytes } : {}),
          ...(failed
            ? {
                errorSignature: "below_pass_mark",
                errorMessage: `Stage "${verdict.stageId}" scored ${verdict.score} with ${verdict.blockers} blockers; the pass mark is ${passMark} with none`,
              }
            : {}),
        },
        { stageReported: true },
      );
      return { next: "done", status };
    });

  return {
    advance: (workerId: string, input: WorkerAdvanceInput): Effect.Effect<NextStep, ControlPlaneError> =>
      Effect.gen(function* () {
        const { decision, saved, events } = yield* decide(workerId, input);
        if (saved) {
          yield* deps.instrumentation.emit({
            eventType: "run_stage_completed",
            actor: `worker:${workerId}`,
            runId: input.runId,
            factoryId: saved.run.factory_id,
            queueId: saved.run.queue_id,
            stageId: saved.finished.stageId,
            workerId,
            ...(saved.finished.sessionId ? { sessionId: saved.finished.sessionId } : {}),
            payload: {
              ok: true,
              durationMs: saved.finished.durationMs,
              costMillicents: saved.finished.costMillicents ?? 0,
              rubricScore: saved.finished.score ?? null,
            },
          });
        }
        for (const event of events) deps.instrumentation.announce(event);
        if (decision.kind === "refused") return yield* new ControlPlaneError({ code: decision.code, message: decision.message });
        if (decision.kind === "finish") return yield* finish(workerId, input, decision);
        const { step } = decision;
        if (step.next === "stage" || (step.next === "released" && step.reason === "review")) {
          yield* deps.instrumentation.emit({
            eventType: step.next === "stage" ? "run_stage_started" : "approval_requested",
            actor: `worker:${workerId}`,
            runId: input.runId,
            stageId: step.next === "stage" ? step.stage.id : step.stageId,
            workerId,
          });
        }
        return step;
      }),
  };
};

export type RunStages = ReturnType<typeof makeRunStages>;

/** A stage result with its absent fields left undefined, as JSON.stringify drops them. */
type StageResultFields = { readonly [Field in keyof StageResult]: StageResult[Field] | undefined };
