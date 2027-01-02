/**
 * What the engine needs from whoever runs it: the run's journal, and a machine to do steps on. The
 * worker's journal speaks HTTP to the control plane; the one in ./testing.ts keeps it in memory.
 */
import type { MadeMedia, MediaRequest } from "@factorify/media-core";
import type { TurnTool } from "@factorify/provider-core";
import { type Effect, type Option, Schema, type Scope } from "effect";
import type {
  AgentChoice,
  AgentThread,
  Answerer,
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
  RunSpendLimit,
  StartStepInput,
  StartStepReply,
  StopStepInput,
  StopStepReply,
  StoodInFor,
  StoredFolder,
  Wait,
} from "./protocol";

export type { MadeMedia };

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
  /** Say what a step had cost, and how long it had run, when it was stopped before it ended. Tried once: whoever stopped it is waiting. */
  readonly stopStep: (step: Unleased<StopStepInput>) => Effect.Effect<StopStepReply, JournalError>;
  /** `insteadOf` as in `AskWaitInput`. */
  readonly askWait: (wait: Wait, insteadOf?: string) => Effect.Effect<AskWaitReply, JournalError>;
  readonly leave: (because: LeaveRunInput["because"]) => Effect.Effect<LeaveRunReply, JournalError>;
  readonly finish: (result: {
    readonly outcome: EntryOutcome;
    readonly artifact?: Artifact | undefined;
    readonly signalsGivenUp?: ReadonlyArray<string> | undefined;
  }) => Effect.Effect<FinishRunReply, JournalError>;
}

/**
 * A step's own failure. `retryable` when the same step may succeed later. `needs` when it takes a
 * capability this worker lacks: the run then goes to a worker that has it, and the step starts again there.
 */
export class StepError extends Schema.TaggedError<StepError>()("StepError", {
  signature: Schema.String,
  message: Schema.String,
  retryable: Schema.optional(Schema.Boolean),
  needs: Schema.optional(Schema.Array(Schema.String)),
  /** What failed, by its name. The engine says it when it hands the failure to the workflow's code. */
  step: Schema.optional(Schema.String),
}) {}

/** A conversation that goes on from question to question, and from run to run. */
export interface StandingConversation {
  /** Where the agent works. An agent keeps its conversations by their folder, so it stays the same, and is not the run's. */
  readonly folder: string;
  /** The run whose conversation goes on when this one has none yet. */
  readonly goesOnFrom?: string | undefined;
}

/**
 * One question. The machine checks the settings against what the model declares before anything is spent: one
 * that it lacks fails the step for good with `agent_setting_unsupported` and says what is accepted.
 */
export interface AgentAsk extends AgentChoice {
  readonly prompt: string;
  /** Whose question it is, when this is a fallback. */
  readonly standsInFor?: StoodInFor;
  /** What the prompt says of an earlier try that was cut off, to be told as well when an operator is answered in its place. */
  readonly cutOff?: string;
  /**
   * The conversation to carry on; a new one starts when absent. When its session has gone on since `turn`,
   * the question must go to a copy that ends there.
   */
  readonly thread?: AgentThread;
  /** Instead of a thread: the question goes on where the conversation is by now. */
  readonly standing?: StandingConversation;
  readonly timeoutSec?: number;
  /** Tools of the workflow's own. */
  readonly tools?: ReadonlyArray<TurnTool>;
  /** The JSON Schema of the answer, for an agent that can be held to one. The prompt says it too. */
  readonly answerSchema?: Schema.JsonObject;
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
  /**
   * How long it may print nothing and compute nothing before it counts as hung and is stopped: by default what
   * `[workers] hung_after_min` says. 0 for a program that waits in silence for something done elsewhere.
   */
  readonly hungAfterSec?: number | undefined;
  /**
   * The provider the program buys from. It is then not started when the run may spend nothing more, or may
   * not pay that provider. What it says it cost counts for this provider, unless it names another.
   */
  readonly spends?: string | undefined;
}

/** A folder of this machine to keep in the bucket. */
export interface FolderToStore {
  /** Its absolute path. It may lie outside the run's folder. */
  readonly folder: string;
  /** The name it has in the bucket: letters, digits, ".", "-" and "_", with "/" between them, as in "renders/2026-10". */
  readonly as: string;
  /** Remove it from this machine once each of its files came back from the bucket with the bytes that the disk has. */
  readonly thenRemove?: boolean | undefined;
}

/** What came of pruning intermediate published artifacts of a run. */
export interface PrunedFiles {
  readonly removed: number;
  readonly freedBytes: number;
}

/** What a machine can do for the step it is running. Costs are recorded as they are incurred. */
export interface StepTools {
  /** A folder all of the run's steps share on this machine. Another machine starts with it empty. */
  readonly folder: string;
  readonly askAgent: (ask: AgentAsk) => Effect.Effect<AgentReply, StepError>;
  /** Whether a provider's model is down to its configured reserve, so a fallback with room answers instead. */
  readonly isAtReserve?: (who: Answerer) => Effect.Effect<boolean>;
  /** Whether it is down to a reserve that nobody may use, so it is not asked at all. */
  readonly stopsAtReserve?: (who: Answerer) => Effect.Effect<boolean>;
  readonly runCommand: (run: CommandRun) => Effect.Effect<string, StepError>;
  /** Have a model make a file. Repeated after a crash, it collects the job that was paid for. */
  readonly generateMedia: (request: MediaRequest, options?: { readonly timeoutSec?: number | undefined }) => Effect.Effect<MadeMedia, StepError>;
  /** Publish a file from the folder, so later steps, reviewers and other machines can reach it. */
  readonly publishFile: (path: string) => Effect.Effect<Artifact, StepError>;
  /** Remove intermediate published files of this run from R2, local storage and artifact records, keeping only `keepUris` and attachments. */
  readonly pruneFiles?: (keepUris: ReadonlyArray<string>) => Effect.Effect<PrunedFiles, StepError>;
  /** Keep a folder of this machine in the bucket, and remove it here when that is asked for and all of it is there. */
  readonly storeFolder: (folder: FolderToStore) => Effect.Effect<StoredFolder, StepError>;
}

export interface StepReport {
  readonly addCost: (cost: { readonly millicents: number; readonly providerId?: string | undefined }) => Effect.Effect<void>;
  readonly setSession: (sessionId: string) => Effect.Effect<void>;
}

/** What the machine gives a step: it must also hear what the step's own code says it spent. */
export type HostTools = StepTools & Pick<StepReport, "addCost">;

/**
 * What a tool keeps in the run's journal while its step is still under way, so that the step repeated
 * after a crash knows what was started, and paid for, before. The cost goes on the note, not on the step.
 */
export interface StepNotes {
  readonly read: (key: string) => Effect.Effect<Option.Option<Schema.Json>>;
  /** The note, or what the work answers with now. The work is not interrupted, and nothing is kept when it fails. */
  readonly once: <E>(
    key: string,
    work: Effect.Effect<{ readonly value: Schema.Json; readonly cost?: Parameters<StepReport["addCost"]>[0] }, E>,
  ) => Effect.Effect<Schema.Json, E | StepError>;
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
    /** What it was given room for. */
    readonly needs: ReadonlyArray<string>;
    readonly run: OpenRun;
    readonly runSpentMillicents: number;
    readonly spendLimit?: RunSpendLimit | undefined;
    /** The providers that a cap cannot be kept with: a key has paid them, and they never named a price. */
    readonly unpriced?: ReadonlyArray<string> | undefined;
    readonly feedback: Feedback | undefined;
    readonly report: StepReport;
    readonly notes: StepNotes;
  }) => Effect.Effect<HostTools, StepError>;
}
