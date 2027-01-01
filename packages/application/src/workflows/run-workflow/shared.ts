/** Shared leased-transaction runner and step helpers for packages/application/src/workflows/run-workflow/. */
import { Cause, Effect } from "effect";
import type { FactorifyConfig } from "@factorify/config";
import {
  type FactoryEventEnvelope,
  findEntry,
  findWorkflowRun,
  forgottenValue,
  holdsRunLease,
  journalSize,
  lastSentBack,
  pinnedWorkflow,
  type R2S3Config,
  recordRunSpend,
  type RunSpans,
  type WorkflowRun,
} from "@domains/factory-runs";
import { recordStepUsage } from "@domains/spend";
import {
  type EntryOutcome,
  type Feedback,
  type FinishStepInput,
  firstTryOf,
  MAX_ENTRY_VALUE_CHARS,
  type OpenRunInput,
  whyJournalIsFull,
  type WorkflowRef,
} from "@factorify/sdk/protocol";
import { inTransaction } from "@factorify/runtime";
import type { EventBus } from "../../platform/adapters";
import type { SqliteDb } from "../../platform/db/sqlite";
import type { Instrumentation } from "../../platform/instrumentation";
import { ControlPlaneError } from "../../platform/schemas";
import { refuse } from "../../platform/use-case";
import type { QueueAndonService } from "../queues-andon";

export type LeasedRun = WorkflowRun & { readonly runId: string; readonly attempt: number; readonly workflow: WorkflowRef };

export interface RunWorkflowDeps {
  readonly db: SqliteDb;
  readonly instrumentation: Instrumentation;
  readonly bus: EventBus;
  readonly queueAndon: QueueAndonService;
  readonly runSpans: RunSpans;
  readonly getConfig: () => FactorifyConfig;
  readonly artifactsRoot: string;
  readonly r2Config?: R2S3Config | undefined;
}

export const tooLarge = (outcome: EntryOutcome, what: string): ControlPlaneError | undefined => {
  const size = JSON.stringify(outcome.ok ? outcome.value : outcome.error).length;
  return size > MAX_ENTRY_VALUE_CHARS
    ? refuse("payload_too_large", `The value of ${what} is ${size} characters; the most is ${MAX_ENTRY_VALUE_CHARS}. Publish a file instead`)
    : undefined;
};

/** The journal has the step by now, so failing to tell of it must not fail the worker's call. */
export const orLog = <A, E>(telling: Effect.Effect<A, E>): Effect.Effect<void> =>
  Effect.asVoid(telling).pipe(Effect.catchCause((cause) => Effect.logWarning("Could not record a step's event or span", Cause.pretty(cause))));

/** Only an attempt that the run reached can have spent or done anything. */
export const isReached = (run: LeasedRun): boolean => run.attempt >= 1 && run.attempt <= run.attempts;

export const makeRunWorkflowContext = (deps: RunWorkflowDeps) => {
  const { orm } = deps.db;

  /** Run `body` in one transaction for the worker that holds the run's lease. */
  const leased = <A>(
    workerId: string,
    { runId, attempt }: OpenRunInput,
    body: (run: LeasedRun, at: string) => A | ControlPlaneError,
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

  /** What was asked for when the run was last sent back, or sent back to `step`, until that step has finished again. */
  const feedbackFor = (runId: string, step?: string): Feedback | undefined => {
    const first = step === undefined ? undefined : firstTryOf(step);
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

  /** What an attempt spent on a step counts once, however often and in whichever way it is reported. */
  const spendOn = (
    run: LeasedRun,
    { name, costMillicents, providerId, usage = [] }: Pick<FinishStepInput, "name" | "costMillicents" | "providerId" | "usage">,
    at: string,
  ) => {
    recordStepUsage(orm, { ...run, step: name }, usage, at);
    return recordRunSpend(orm, { ...run, stageId: name, costMillicents, providerId }, at);
  };

  return { orm, deps, leased, feedbackFor, journalFull, spendOn };
};

export type RunWorkflowContext = ReturnType<typeof makeRunWorkflowContext>;
