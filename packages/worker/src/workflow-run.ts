/** Carrying out one claimed attempt at a run of a typed workflow. */
import { type AttemptAbortReason, type ClaimSpendLimits, pinnedWorkflow } from "@tx-agent-kit/application/control-plane/worker";
import type { JournalError } from "@tx-agent-kit/sdk";
import type { AttemptEnd, runWorkflow, WorkflowRegistry } from "@tx-agent-kit/sdk/engine";
import { workflowKey } from "@tx-agent-kit/sdk/protocol";
import { Effect } from "effect";
import type { ClaimedRun, ControlPlaneClient } from "./client";
import type { ExecutionOutcome, WorkerRuntimeConfig } from "./runtime-config";
import type { LaneKeeper } from "./lane-keeper";
import type { OwedSpendStore } from "./owed-spend";
import { makeRunJournal } from "./run-journal";
import { makeSpendLedger } from "./spend-ledger";
import { makeStepHost } from "./step-host";
import type { Spend } from "./step-work";

/** How an attempt ended, for the claim loop to report. */
export interface AttemptResult {
  /** What the control plane has yet to be told; null when it has let go of the run or ended it. */
  readonly outcome: ExecutionOutcome | null;
  /** What steps spent that no saved step carries: each is reported on its own. */
  readonly owed: ReadonlyArray<ExecutionOutcome>;
  /** Set when the control plane, and not this worker, ended the attempt early. */
  readonly ended?: AttemptAbortReason;
}

const untilAborted = (signal: AbortSignal): Effect.Effect<"aborted"> =>
  Effect.callback((resume) => {
    const stop = () => resume(Effect.succeed("aborted"));
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    return Effect.sync(() => signal.removeEventListener("abort", stop));
  });

/**
 * Call the workflow from the top against the run's journal. An abort interrupts it: the steps under
 * way are stopped, nothing more is written, and what they had spent is still reported.
 */
export const runWorkflowAttempt = (job: {
  readonly run: ClaimedRun;
  readonly registry: WorkflowRegistry;
  readonly runWorkflow: typeof runWorkflow;
  readonly client: ControlPlaneClient;
  readonly runtime: WorkerRuntimeConfig;
  readonly lanes: LaneKeeper;
  readonly signal: AbortSignal;
  readonly spendLimits: ClaimSpendLimits | undefined;
  readonly owedSpend: OwedSpendStore;
  readonly retryBaseMs: number;
  /** Called once the first step has its room: the worker may claim again. */
  readonly onPlaced: () => void;
}): Effect.Effect<AttemptResult> =>
  Effect.suspend(() => {
    const { run, client, signal } = job;
    const startedAt = Date.now();
    const ref = pinnedWorkflow(run.manifest_json);
    const at = (stageId: string) => ({ ok: false, stageId, durationMs: Date.now() - startedAt });
    const failure = (errorSignature: string, errorMessage: string, retryable: boolean): ExecutionOutcome => ({
      ...at(run.current_stage),
      errorSignature,
      errorMessage: errorMessage.slice(0, 2000),
      ...(retryable ? { retryable } : {}),
    });
    if (ref === undefined) {
      const message = "The run was made before its factory had a workflow, so there is nothing to carry out. Queue it again";
      return Effect.succeed({ outcome: failure("stages_removed", message, false), owed: [] });
    }
    const workflow = job.registry.find(ref);
    if (workflow === undefined) {
      return Effect.succeed({ outcome: failure("workflow_not_loaded", `This worker does not have ${workflowKey(ref)}`, true), owed: [] });
    }

    const ledger = makeSpendLedger((owed) => job.owedSpend.keep({ runId: run.id, attempt: run.attempts, owed }));
    ledger.known(job.spendLimits?.runSpentMillicents ?? 0);
    const journal = makeRunJournal(client, { runId: run.id, attempt: run.attempts }, job.retryBaseMs);
    /** Keep the ledger right about a step's cost, whether or not the control plane took it. */
    const accounted = <A>(step: Spend & { readonly name: string }, call: Effect.Effect<A, JournalError>): Effect.Effect<A, JournalError> =>
      call.pipe(
        Effect.tap(() => Effect.sync(() => ledger.settle(step.name, step.costMillicents))),
        Effect.tapError(() => Effect.sync(() => ledger.owe(step.name, step))),
      );
    const machine = {
      journal: {
        ...journal,
        finishStep: (step: Parameters<typeof journal.finishStep>[0]) => accounted(step, journal.finishStep(step)),
        stopStep: (step: Parameters<typeof journal.stopStep>[0]) => accounted(step, journal.stopStep(step)),
      },
      host: makeStepHost({ ...job, ledger }),
    };

    const result = (outcome: ExecutionOutcome | null, ended?: AttemptAbortReason): AttemptResult => ({
      outcome,
      owed: ledger.owed().map(({ step, costMillicents, providerId }) => ({ ...at(step), costMillicents, ...(providerId === undefined ? {} : { providerId }) })),
      ...(ended === undefined ? {} : { ended }),
    });
    const onEnd = (end: AttemptEnd | "aborted"): AttemptResult => {
      if (end === "aborted") return result(at(run.current_stage));
      return end.end === "cancelled" ? result(at(run.current_stage), "cancel_requested") : result(null);
    };
    const onJournalError = ({ reason, message }: JournalError): AttemptResult =>
      reason === "lease_lost"
        ? result(null, "lease_lost")
        : result(failure(`journal_${reason}`, `The control plane did not take the run on: ${message}`, reason === "unavailable"));

    // The loser's steps have stopped by the time the race answers.
    return Effect.raceFirst(job.runWorkflow(workflow, machine), untilAborted(signal)).pipe(
      Effect.match({ onSuccess: onEnd, onFailure: onJournalError }),
      Effect.catchDefect((defect) =>
        Effect.succeed(result(failure("worker_defect", defect instanceof Error ? `${defect.name}: ${defect.message}` : String(defect), false))),
      ),
    );
  });
