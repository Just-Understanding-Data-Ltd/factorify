/** Carrying out one claimed attempt at a run of a typed workflow. */
import { type AttemptAbortReason, type ClaimSpendLimits, pinnedWorkflow, SHUTDOWN_SIGNATURE } from "@factorify/application/control-plane/worker";
import { untilAborted } from "@factorify/provider-core";
import { HangLimit } from "@factorify/provider-core/node";
import type { JournalError } from "@factorify/sdk";
import type { AttemptEnd, runWorkflow, WorkflowRegistry } from "@factorify/sdk/engine";
import { type StepUsage, workflowKey } from "@factorify/sdk/protocol";
import { Effect, identity } from "effect";
import type { ClaimedRun, ControlPlaneClient, WorkerClientError } from "./client";
import type { ExecutionOutcome, Spend, WorkerRuntimeConfig } from "./runtime-config";
import type { QueueKeeper } from "./queue-keeper";
import type { OwedSpend, OwedSpendStore } from "./owed-spend";
import { makeRunJournal } from "./run-journal";
import { makeSpendLedger } from "./spend-ledger";
import { makeStepHost } from "./step-host";

/** How an attempt ended, for the claim loop to report. */
interface AttemptResult {
  /** What the control plane has yet to be told; null when it has let go of the run or ended it. */
  readonly outcome: ExecutionOutcome | null;
  /** What steps spent that no saved step carries: each is reported on its own. */
  readonly owed: ReadonlyArray<ExecutionOutcome>;
  /** Those of the steps that used something no report of theirs has told, with what that was. */
  readonly used: ReadonlyArray<OwedSpend>;
  /** Set when the control plane, and not this worker, ended the attempt early. */
  readonly ended?: AttemptAbortReason;
  /** Set when the control plane gave an answer about the run that this worker cannot read. */
  readonly unreadable?: WorkerClientError;
}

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
  readonly queues: QueueKeeper;
  readonly signal: AbortSignal;
  readonly spendLimits: ClaimSpendLimits | undefined;
  /** An older control plane does not say it. */
  readonly hungAfterSec?: number | undefined;
  readonly owedSpend: OwedSpendStore;
  readonly retryBaseMs: number;
  /** Called once the first step has its room: the worker may claim again. */
  readonly onPlaced: () => void;
}): Effect.Effect<AttemptResult> =>
  Effect.suspend(() => {
    const { run, client, signal } = job;
    const startedAt = Date.now();
    const ref = pinnedWorkflow(run.manifest_json);
    const at = (stageId: string) => ({ stageId, durationMs: Date.now() - startedAt });
    const failure = (errorSignature: string, errorMessage: string, retryable: boolean): ExecutionOutcome => ({
      ...at(run.current_stage),
      errorSignature,
      errorMessage: errorMessage.slice(0, 2000),
      ...(retryable ? { retryable } : {}),
    });
    const workflow = ref && job.registry.find(ref);
    if (workflow === undefined) {
      const missing = ref ? workflowKey(ref) : "the workflow of this run";
      return Effect.succeed({ outcome: failure("workflow_not_loaded", `This worker does not have ${missing}`, true), owed: [], used: [] });
    }

    const ledger = makeSpendLedger((owed) => job.owedSpend.keep({ runId: run.id, attempt: run.attempts, owed }));
    let unreadable: WorkerClientError | undefined;
    const journal = makeRunJournal(client, { runId: run.id, attempt: run.attempts }, job.retryBaseMs, (error) => { unreadable ??= error; });
    /** Report a step with what it used, and keep the ledger right about that and its cost, whether or not the control plane took them. */
    const accounted =
      <S extends Spend & { readonly name: string }, A>(report: (step: S & { readonly usage: ReadonlyArray<StepUsage> | undefined }) => Effect.Effect<A, JournalError>) =>
      (step: S): Effect.Effect<A, JournalError> =>
        Effect.suspend(() => report({ ...step, usage: ledger.usageOf(step.name) })).pipe(
          Effect.tap(() => Effect.sync(() => ledger.settle(step.name, step.costMillicents))),
          Effect.tapError(() => Effect.sync(() => ledger.owe(step.name, step))),
        );
    const host = makeStepHost({ ...job, ledger });
    const machine: Parameters<typeof runWorkflow>[1] = {
      journal: {
        ...journal,
        // Only this worker knows what its queues stand for.
        startStep: (step) => journal.startStep({ ...step, resources: job.queues.resourcesFor(step.needs ?? []) }),
        finishStep: accounted(journal.finishStep),
        stopStep: accounted(journal.stopStep),
      },
      host,
    };

    const result = (outcome: ExecutionOutcome | null, ended?: AttemptAbortReason): AttemptResult => ({
      outcome,
      owed: ledger.owed().flatMap(({ step, costMillicents, providerId }) => (costMillicents === 0 ? [] : [{ ...at(step), costMillicents, ...(providerId === undefined ? {} : { providerId }) }])),
      used: ledger.owed().filter(({ usage }) => usage !== undefined),
      ...(ended === undefined ? {} : { ended }),
      ...(unreadable === undefined ? {} : { unreadable }),
    });
    const onEnd = (end: AttemptEnd | "aborted"): AttemptResult => {
      if (end === "aborted") return result(at(run.current_stage));
      return end.end === "cancelled" ? result(at(run.current_stage), "cancel_requested") : result(null);
    };
    const onJournalError = ({ reason, message }: JournalError): AttemptResult =>
      reason === "lease_lost"
        ? result(null, "lease_lost")
        : // What only this worker cannot read must use up none of the run's tries, so it is given back as by a worker that stops.
          result(failure(unreadable && reason === "unavailable" ? SHUTDOWN_SIGNATURE : `journal_${reason}`, `The control plane did not take the run on: ${message}`, reason === "unavailable"));

    // The loser's steps have stopped by the time the race answers.
    return Effect.raceFirst(job.runWorkflow(workflow, machine), Effect.as(untilAborted(signal), "aborted" as const)).pipe(
      job.hungAfterSec === undefined ? identity : Effect.provideService(HangLimit, { afterMs: job.hungAfterSec * 1000 }),
      Effect.match({ onSuccess: onEnd, onFailure: onJournalError }),
      Effect.catchDefect((defect) =>
        Effect.succeed(result(failure("worker_defect", defect instanceof Error ? `${defect.name}: ${defect.message}` : String(defect), false))),
      ),
      Effect.ensuring(Effect.sync(host.end)),
    );
  });
