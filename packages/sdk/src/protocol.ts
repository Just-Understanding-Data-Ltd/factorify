/**
 * What a worker and the control plane say to each other while a worker carries out a typed workflow.
 *
 * A workflow is code. The worker that leased a run calls it from the top each time; every named thing
 * it does (a step, a review, a timer, a signal, a child run) is one entry in the run's journal, which
 * only the control plane writes. An entry that is finished answers at once instead of happening again.
 *
 * Every call names the worker, the run and the attempt it claimed. The control plane refuses a call
 * whose lease has moved on with a conflict, and the worker then drops the attempt.
 */
import { ReasoningLevelSchema, TurnSettingsSchema } from "@factorify/provider-core/model";
import { Schema } from "effect";

/** The most characters one entry's value may hold as JSON. Larger output belongs in a file. */
export const MAX_ENTRY_VALUE_CHARS = 262_144;

/** Names become journal keys and appear in the workbench: letters, digits, and . _ - / # between them. */
export const EntryNameSchema = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._\-/#]{0,119}$/)),
);

/** Parts a step's name from the key of its note. */
export const NOTE_MARK = "##";
/**
 * What a step keeps while it is still under way, such as the id of a job it paid for, is an entry of its
 * own, finished before the step is. The workflow's own names cannot have the mark.
 */
export const noteName = (step: string, key: string): string => `${step}${NOTE_MARK}${key}`;
export const isNote = (name: string): boolean => name.includes(NOTE_MARK);
/** The step an entry is, or is a note of. */
export const stepOfEntry = (name: string): string => name.split(NOTE_MARK)[0] ?? name;

export const EntryKindSchema = Schema.Literals(["step", "eval", "review", "timer", "signal", "child"]);
export type EntryKind = typeof EntryKindSchema.Type;

/** Which workflow a run carries out. A run keeps the version it was created with. */
export const WorkflowRefSchema = Schema.Struct({
  name: Schema.String,
  version: Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0))),
});
export type WorkflowRef = typeof WorkflowRefSchema.Type;

/** How a worker lists a workflow it can carry out: `name@version`. */
export const workflowKey = ({ name, version }: WorkflowRef): string => `${name}@${version}`;

export const ArtifactSchema = Schema.Struct({
  uri: Schema.String,
  sha256: Schema.String,
  mimeType: Schema.String,
  bytes: Schema.Number,
});
export type Artifact = typeof ArtifactSchema.Type;

/** Why an entry failed. `signature` is short and stable, for grouping; `message` is for a person. */
export const EntryErrorSchema = Schema.Struct({ signature: Schema.String, message: Schema.String });
export type EntryError = typeof EntryErrorSchema.Type;

/** How a finished entry ended, as the journal keeps it and a replay reads it. */
export const EntryOutcomeSchema = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), value: Schema.Json }),
  Schema.Struct({ ok: Schema.Literal(false), error: EntryErrorSchema }),
]);
export type EntryOutcome = typeof EntryOutcomeSchema.Type;

/** How the work did on one criterion of its rubric. An eval's value holds these when it was judged by criterion. */
export const CriterionResultSchema = Schema.Struct({
  /** The criterion's id in the rubric. */
  id: Schema.String,
  /** 0 to 100. */
  score: Schema.Number,
  passed: Schema.Boolean,
  /** What the judge saw that decided it. */
  evidence: Schema.String,
});
export type CriterionResult = typeof CriterionResultSchema.Type;

/** What a review resolves to. */
export const ReviewValueSchema = Schema.Struct({
  by: Schema.String,
  note: Schema.optional(Schema.String),
  /** True when the factory's approval rule passed the work without a person. */
  automatic: Schema.Boolean,
});
export type ReviewValue = typeof ReviewValueSchema.Type;

/** What a person or a check asked for when the run was sent back to a step. */
export const FeedbackSchema = Schema.Struct({
  /** The step the run went back to; only it is given the note. */
  step: Schema.String,
  note: Schema.String,
  /** What that step produced before it was sent back. */
  previous: Schema.optional(Schema.Json),
});
export type Feedback = typeof FeedbackSchema.Type;

const Lease = { runId: Schema.String, attempt: Schema.Int };

// Open: what the worker needs to start or replay the workflow.

export const OpenRunInputSchema = Schema.Struct(Lease);
export type OpenRunInput = typeof OpenRunInputSchema.Type;

export const OpenRunSchema = Schema.Struct({
  workflow: WorkflowRefSchema,
  title: Schema.String,
  input: Schema.Json,
  arm: Schema.JsonObject,
  /** The rubric's criteria, as the JSON text its factory gave. */
  rubric: Schema.optional(Schema.String),
  passMark: Schema.Number,
  /** Every finished entry, in the order they finished. */
  finished: Schema.Array(Schema.Struct({ name: Schema.String, kind: EntryKindSchema, outcome: EntryOutcomeSchema })),
  feedback: Schema.optional(FeedbackSchema),
});
export type OpenRun = typeof OpenRunSchema.Type;

// Steps.

export const StartStepInputSchema = Schema.Struct({
  ...Lease,
  name: EntryNameSchema,
  kind: Schema.Literals(["step", "eval"]),
});
export type StartStepInput = typeof StartStepInputSchema.Type;

export const StartStepReplySchema = Schema.Union([
  /** Do the work. `runSpentMillicents` is what the run has cost so far. */
  Schema.Struct({ next: Schema.Literal("run"), runSpentMillicents: Schema.Number }),
  /** The step had already finished. */
  Schema.Struct({ next: Schema.Literal("finished"), outcome: EntryOutcomeSchema }),
  /** The run's cancellation was requested. */
  Schema.Struct({ next: Schema.Literal("cancel") }),
]);
export type StartStepReply = typeof StartStepReplySchema.Type;

/** Who answers a question, with every setting decided. */
export const AgentChoiceSchema = Schema.Struct({
  /** The name of the agent, when the question was for one that has a name. */
  agent: Schema.optionalKey(Schema.String),
  /** The provider instance that answers. */
  instanceId: Schema.String,
  /** The instance's default model when absent. */
  model: Schema.optionalKey(Schema.String),
  /** The model's own level when absent. */
  reasoning: Schema.optionalKey(ReasoningLevelSchema),
  options: Schema.optionalKey(TurnSettingsSchema),
});
export type AgentChoice = typeof AgentChoiceSchema.Type;

/** Who a step asked. */
export const AskedAgentSchema = Schema.Struct({
  ...AgentChoiceSchema.fields,
  /** The names of the tools the step gave it; absent when it gave none. */
  tools: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type AskedAgent = typeof AskedAgentSchema.Type;

/**
 * A conversation up to one answer, and who holds it. It never changes: carrying it on answers with a new
 * thread, so going back to an earlier one leaves out what was said since.
 */
export const AgentThreadSchema = Schema.Struct({
  ...AgentChoiceSchema.fields,
  sessionId: Schema.String,
  /** The place of the answer in the session. Messages after it are not part of the thread. */
  turn: Schema.Int,
});
export type AgentThread = typeof AgentThreadSchema.Type;

/** An external item created by a step in another system, linked to the run. */
export const PublishedRefSchema = Schema.Struct({
  system: Schema.NonEmptyString,
  kind: Schema.NonEmptyString,
  externalId: Schema.NonEmptyString,
  url: Schema.optionalKey(Schema.String),
  publishedAt: Schema.NonEmptyString,
});
export type PublishedRef = typeof PublishedRefSchema.Type;

export const FinishStepInputSchema = Schema.Struct({
  ...Lease,
  name: EntryNameSchema,
  kind: Schema.Literals(["step", "eval"]),
  outcome: EntryOutcomeSchema,
  /** For a failure: whether the same step may succeed later (a provider outage, not bad input). */
  retryable: Schema.optional(Schema.Boolean),
  durationMs: Schema.Number,
  costMillicents: Schema.optional(Schema.Number),
  providerId: Schema.optional(Schema.String),
  sessionId: Schema.optional(Schema.String),
  /** Who the step asked, with the settings they were given: one for each question, in order. */
  agents: Schema.optional(Schema.Array(AskedAgentSchema)),
  /** The file the step published, if any. */
  artifact: Schema.optional(ArtifactSchema),
  /** External refs published by this step, saved in the same transaction as the step outcome. */
  refs: Schema.optional(Schema.Array(PublishedRefSchema)),
  /** For an eval step: its verdict on the run's work. */
  score: Schema.optional(Schema.Number),
  blockers: Schema.optional(Schema.Number),
});
export type FinishStepInput = typeof FinishStepInputSchema.Type;

export const FinishStepReplySchema = Schema.Union([
  /** Saved. The workflow carries on with this outcome (the first one saved, when it was saved before). */
  Schema.Struct({ next: Schema.Literal("continue"), outcome: EntryOutcomeSchema }),
  /** A retryable failure with attempts left: nothing was saved, and the worker leaves the run to retry. */
  Schema.Struct({ next: Schema.Literal("retry") }),
]);
export type FinishStepReply = typeof FinishStepReplySchema.Type;

/**
 * What a step had cost when it was stopped before it ended: a sibling failed, a race was lost, or the
 * attempt is over. It has no outcome, so nothing else about it is saved.
 */
export const StopStepInputSchema = Schema.Struct({
  ...Lease,
  name: EntryNameSchema,
  costMillicents: Schema.Number,
  providerId: Schema.optional(Schema.String),
});
export type StopStepInput = typeof StopStepInputSchema.Type;
/** `recorded` is false when this attempt's cost of the step was recorded before. */
export const StopStepReplySchema = Schema.Struct({ recorded: Schema.Boolean });
export type StopStepReply = typeof StopStepReplySchema.Type;

// Waits: anything the run may have to be put down for.

export const WaitSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("review"),
    name: EntryNameSchema,
    /** Where a rewind that names no step goes; the step before the review when absent. */
    rewindTo: Schema.optional(EntryNameSchema),
    /** What the reviewer is asked to look at. */
    show: Schema.optional(Schema.Json),
  }),
  Schema.Struct({ kind: Schema.Literal("timer"), name: EntryNameSchema, durationMs: Schema.Number }),
  Schema.Struct({ kind: Schema.Literal("signal"), name: EntryNameSchema }),
  Schema.Struct({
    kind: Schema.Literal("child"),
    name: EntryNameSchema,
    factoryId: Schema.String,
    title: Schema.String,
    input: Schema.Json,
    armId: Schema.optional(Schema.String),
  }),
]);
export type Wait = typeof WaitSchema.Type;

/**
 * Ask for a wait's answer. The first call starts it: it sets the timer, starts the child run, or lets
 * the factory's rule approve the review. Asking again changes nothing.
 */
export const AskWaitInputSchema = Schema.Struct({ ...Lease, wait: WaitSchema });
export type AskWaitInput = typeof AskWaitInputSchema.Type;

export const AskWaitReplySchema = Schema.Union([
  Schema.Struct({ state: Schema.Literal("ready"), outcome: EntryOutcomeSchema }),
  Schema.Struct({ state: Schema.Literal("waiting") }),
]);
export type AskWaitReply = typeof AskWaitReplySchema.Type;

// Letting go of the run, once nothing it started is still going on.

export const LeaveRunInputSchema = Schema.Struct({
  ...Lease,
  because: Schema.Union([
    /** Every branch waits. The run wakes when any of these is ready; at once if one already is. */
    Schema.Struct({ reason: Schema.Literal("waiting"), names: Schema.Array(EntryNameSchema) }),
    /** The next step needs a worker with these capabilities. */
    Schema.Struct({ reason: Schema.Literal("elsewhere"), step: EntryNameSchema, needs: Schema.Array(Schema.String) }),
    /** A step failed for now: the attempt counts as failed and the run is queued again after the backoff. */
    Schema.Struct({ reason: Schema.Literal("retry"), step: EntryNameSchema, error: EntryErrorSchema }),
  ]),
});
export type LeaveRunInput = typeof LeaveRunInputSchema.Type;

export const LeaveRunReplySchema = Schema.Struct({ status: Schema.String });
export type LeaveRunReply = typeof LeaveRunReplySchema.Type;

// The end of the workflow.

export const FinishRunInputSchema = Schema.Struct({
  ...Lease,
  outcome: EntryOutcomeSchema,
  /** The run's result when it is a file; otherwise the control plane keeps the value as text or JSON. */
  artifact: Schema.optional(ArtifactSchema),
});
export type FinishRunInput = typeof FinishRunInputSchema.Type;

/** A run whose last verdict turned the work down, with nobody approving it since, ends failed even so. */
export const FinishRunReplySchema = Schema.Struct({ status: Schema.String });
export type FinishRunReply = typeof FinishRunReplySchema.Type;

// What the workbench reads: the run's entries, in the order they started.

export const RunEntrySchema = Schema.Struct({
  name: Schema.String,
  kind: EntryKindSchema,
  /** `forgotten` entries were sent back by a rewind or a rerun, and are kept for history. */
  status: Schema.Literals(["running", "waiting", "completed", "failed", "forgotten"]),
  /** Starts and finishes share one counter per run, so what ran at the same time can be told. */
  startedSeq: Schema.Int,
  finishedSeq: Schema.NullOr(Schema.Int),
  startedAt: Schema.String,
  finishedAt: Schema.NullOr(Schema.String),
  attempt: Schema.Int,
  workerId: Schema.NullOr(Schema.String),
  durationMs: Schema.NullOr(Schema.Number),
  costMillicents: Schema.NullOr(Schema.Number),
  score: Schema.NullOr(Schema.Number),
  blockers: Schema.NullOr(Schema.Number),
  outcome: Schema.NullOr(EntryOutcomeSchema),
  artifact: Schema.NullOr(ArtifactSchema),
  wakeAt: Schema.NullOr(Schema.String),
  childRunId: Schema.NullOr(Schema.String),
  /** Who the step asked, with the settings they were given: one for each question, in order. */
  agents: Schema.optional(Schema.Array(AskedAgentSchema)),
  /** What a review asks the reviewer to look at. */
  show: Schema.optional(Schema.Json),
});
export type RunEntry = typeof RunEntrySchema.Type;
