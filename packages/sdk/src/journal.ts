/**
 * What the engine needs from whoever runs it: the run's journal, and a machine to do steps on. The
 * worker's journal speaks HTTP to the control plane; the one in ./testing.ts keeps it in memory.
 */
import { type Effect, Schema, type Scope } from "effect";
import type {
  AgentChoice,
  AgentThread,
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

/**
 * One question. The machine checks the settings against what the model declares before anything is spent: one
 * that it lacks, or an option that is its reasoning control beside `reasoning`, fails the step for good with
 * `agent_setting_unsupported` and says what is accepted.
 */
export interface AgentAsk extends AgentChoice {
  readonly prompt: string;
  /**
   * The conversation to carry on; a new one starts when absent. When its session has gone on since `turn`,
   * the question must go to a copy that ends there.
   */
  readonly thread?: AgentThread;
  readonly timeoutSec?: number;
}

export interface AgentReply {
  readonly text: string;
  /** The conversation up to this answer, with the settings it was really given. */
  readonly thread: AgentThread;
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
  readonly askAgent: (ask: AgentAsk) => Effect.Effect<AgentReply, StepError>;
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
