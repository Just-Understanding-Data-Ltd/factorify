import {
  abortedAttemptReport,
  type ClaimSpendLimits,
  isRetryableStatus,
} from "@tx-agent-kit/application/control-plane/worker";
import { Effect, Schedule } from "effect";
import type { ClaimedRun, ControlPlaneClient, FinishedStage, NextStep } from "./client";
import type { ExecutionOutcome, WorkerRuntimeConfig } from "./executors";
import type { LaneKeeper } from "./lane-keeper";
import { runStage } from "./stages";

/** What the worker still has to report for the run; null when the control plane has let go of it or ended it. */
export type PlannedRunEnd = ExecutionOutcome | null;

const lanesOf = (step: NextStep): ReadonlyArray<string> => (step.next === "stage" ? (step.stage.capabilities ?? []) : []);

/**
 * Take a planned run from stage to stage until the control plane says stop. Between two stages the
 * run asks for the next one with the room this worker has then, its own slot included, so a run
 * whose next lane is full goes back on the queue instead of holding a slot while it waits.
 */
export const runPlannedStages = (job: {
  readonly run: ClaimedRun;
  readonly client: ControlPlaneClient;
  readonly runtime: WorkerRuntimeConfig;
  readonly lanes: LaneKeeper;
  readonly signal: AbortSignal;
  readonly spendLimits: ClaimSpendLimits | undefined;
  readonly retryBaseMs: number;
  /** Called once the run has its first slot, or needs none: the worker may claim again. */
  readonly onPlaced: () => void;
}): Effect.Effect<PlannedRunEnd> =>
  Effect.gen(function* () {
    const { run, client, lanes, signal } = job;
    let finished: FinishedStage | undefined;
    let placed = false;
    while (true) {
      const report = finished;
      const taken = yield* lanes
        .take(
          (available) =>
            client.advance({ runId: run.id, attempt: run.attempts, available, ...(report ? { finished: report } : {}) }).pipe(
              Effect.retry({ schedule: Schedule.exponential(`${job.retryBaseMs} millis`), times: 6, while: (err) => isRetryableStatus(err.status) }),
            ),
          lanesOf,
        )
        .pipe(Effect.result);
      if (!placed) {
        placed = true;
        job.onPlaced();
      }
      if (taken._tag === "Failure") {
        const { status, message } = taken.failure;
        // 409: the lease has moved on, and the control plane has kept what the stage cost.
        if (status === 409) return null;
        return {
          ok: false,
          stageId: report?.stageId ?? run.current_stage,
          durationMs: 0,
          retryable: isRetryableStatus(status),
          errorSignature: "advance_failed",
          errorMessage: `The control plane did not take the run on: ${message}`,
        };
      }
      const { given: step, release } = taken.success;
      if (step.next === "released" || step.next === "done") return null;
      if (step.next === "cancel") {
        const cancelled = abortedAttemptReport({ runId: run.id, attempt: run.attempts }, { stageId: run.current_stage, durationMs: 0 }, "cancel_requested");
        return cancelled ?? null;
      }
      if (step.next === "invalid") {
        return { ok: false, stageId: run.current_stage, durationMs: 0, errorSignature: "invalid_stage_plan", errorMessage: step.message };
      }
      const outcome = yield* runStage({
        run,
        stage: step.stage,
        input: step.input,
        client,
        runtime: job.runtime,
        signal,
        spendLimits: job.spendLimits ? { ...job.spendLimits, runSpentMillicents: step.runSpentMillicents } : undefined,
      }).pipe(Effect.ensuring(Effect.sync(release)));
      if (!outcome.ok) {
        if (outcome.failure.errorSignature?.startsWith("provider_rate_limit_")) lanes.rateLimited(step.stage.capabilities ?? []);
        return outcome.failure;
      }
      // A stage cut short by an abort may still end well: its result is saved if the lease holds, and refused if not.
      ({ finished } = outcome);
    }
  });
