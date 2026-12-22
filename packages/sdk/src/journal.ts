/**
 * What the engine needs from whoever runs it: the run's journal, and a machine to do steps on. The
 * worker's journal speaks HTTP to the control plane; the one in ./testing.ts keeps it in memory.
 */
import { type Effect, Schema, type Scope } from "effect";
import type {
  Artifact,
  AskWaitReply,
  Feedback,
  FinishRunReply,
  FinishStepInput,
  FinishStepReply,
  EntryOutcome,
  LeaveRunInput,
  LeaveRunReply,
  OpenRun,
  StartStepInput,
  StartStepReply,
  StopStepInput,
  StopStepReply,
  Wait,
} from "./protocol";

/** `lease_lost`: another attempt holds the run now. `unavailable`: the control plane could not be reached. */
export class JournalError extends Schema.TaggedError<JournalError>()("JournalError", {
  reason: Schema.Literals(["lease_lost", "unavailable", "refused"]),
  message: Schema.String,
}) {}

type Unleased<A> = A extends { readonly runId: string } ? Omit<A, "runId" | "attempt"> : never;

/** One attempt's view of its run's journal: the lease is already bound to it. */
export interface RunJournal {
  readonly runId: string;
  /** Which attempt at the run this is: the number its lease was given. */
  readonly attempt: number;
  readonly open: Effect.Effect<OpenRun, JournalError>;
  readonly startStep: (step: Unleased<StartStepInput>) => Effect.Effect<StartStepReply, JournalError>;
  readonly finishStep: (step: Unleased<FinishStepInput>) => Effect.Effect<FinishStepReply, JournalError>;
  /** Say what a step had cost when it was stopped before it ended. Tried once: whoever stopped it is waiting. */
  readonly stopStep: (step: Unleased<StopStepInput>) => Effect.Effect<StopStepReply, JournalError>;
  readonly askWait: (wait: Wait) => Effect.Effect<AskWaitReply, JournalError>;
  readonly leave: (because: LeaveRunInput["because"]) => Effect.Effect<LeaveRunReply, JournalError>;
  readonly finish: (result: {
    readonly outcome: EntryOutcome;
    readonly artifact?: Artifact | undefined;
  }) => Effect.Effect<FinishRunReply, JournalError>;
}

/** A step's own failure. `retryable` when the same step may succeed later. */
export class StepError extends Schema.TaggedError<StepError>()("StepError", {
  signature: Schema.String,
  message: Schema.String,
  retryable: Schema.optional(Schema.Boolean),
}) {}

export interface AgentAsk {
  readonly prompt: string;
  /** The registered agent to ask; the arm's `provider`, else claude, when absent. */
  readonly provider?: string | undefined;
  readonly model?: string | undefined;
  readonly timeoutSec?: number | undefined;
}

export interface CommandRun {
  readonly command: readonly [string, ...ReadonlyArray<string>];
  /** Text the command reads on stdin. */
  readonly stdin?: string | undefined;
  readonly timeoutSec?: number | undefined;
}

/** What a machine can do for the step it is running. Costs are recorded as they are incurred. */
export interface StepTools {
  /** A folder all of the run's steps share on this machine. Another machine starts with it empty. */
  readonly folder: string;
  readonly askAgent: (ask: AgentAsk) => Effect.Effect<string, StepError>;
  readonly runCommand: (run: CommandRun) => Effect.Effect<string, StepError>;
  /** Publish a file from the folder, so later steps, reviewers and other machines can reach it. */
  readonly publishFile: (path: string) => Effect.Effect<Artifact, StepError>;
}

export interface StepReport {
  readonly addCost: (cost: { readonly millicents: number; readonly providerId?: string | undefined }) => Effect.Effect<void>;
  readonly setSession: (sessionId: string) => Effect.Effect<void>;
}

/** The machine steps run on. */
export interface StepHost {
  /**
   * Take room for a step for as long as the scope is open. `elsewhere` when this worker lacks a
   * capability, or when it has no room now and `wait` is false.
   */
  readonly takeRoom: (
    needs: ReadonlyArray<string>,
    options: { readonly wait: boolean },
  ) => Effect.Effect<"taken" | "elsewhere", never, Scope.Scope>;
  readonly tools: (step: {
    readonly name: string;
    readonly run: OpenRun;
    readonly runSpentMillicents: number;
    readonly feedback: Feedback | undefined;
    readonly report: StepReport;
  }) => Effect.Effect<StepTools, StepError>;
}
