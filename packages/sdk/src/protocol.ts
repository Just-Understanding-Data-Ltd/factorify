/**
 * What a worker and the control plane say to each other while a worker carries out a typed workflow, and
 * at the end what a person is shown of a run and says about it.
 *
 * A workflow is code. The worker that leased a run calls it from the top each time; every named thing
 * it does (a step, a review, a timer, a signal, a child run) is one entry in the run's journal, which
 * only the control plane writes. An entry that is finished answers at once instead of happening again.
 *
 * Every call names the worker, the run and the attempt it claimed. The control plane refuses a call
 * whose lease has moved on with a conflict, and the worker then drops the attempt.
 */
import { isRateLimitSignature } from "@factorify/media-core";
import { ReasoningLevelSchema, TokensByKindSchema, TurnSettingsSchema } from "@factorify/provider-core/model";
import { Effect, Option, Schema } from "effect";
import { AcceptedValueSchema } from "./accepted-value";

/** How the failure is called of an agent or a media provider that has no room now. Its id follows. */
export { NO_ROOM } from "@factorify/media-core";
export { acceptedBy, type AcceptedValue, alternativesOf, fieldsOf, inPart, jsonSchemaOf, whyItDoesNotFit, type WorkflowSchemas, WorkflowSchemasSchema } from "./accepted-value";
export { MEDIA_TYPE, mimeTypeOf, textFileOf } from "./file-types";

/** The most characters one entry's value may hold as JSON. Larger output belongs in a file. */
export const MAX_ENTRY_VALUE_CHARS = 1_048_576;

/**
 * The most entries a run may have, notes included and forgotten ones not. Every attempt is sent all of them, so a
 * loop without an end would slow every run down.
 */
export const MAX_LIVE_ENTRIES = 5000;

/** The most bytes that the outcomes of these entries may have together, for the same reason. */
export const MAX_JOURNAL_BYTES = 50 * 1024 * 1024;

/** How much of these two a run has used. */
export interface JournalSize {
  readonly entries: number;
  readonly bytes: number;
}

/** Why a run whose journal is this large may start nothing that is not in it yet, if so. */
export const whyJournalIsFull = ({ entries, bytes }: JournalSize): string | undefined => {
  if (entries >= MAX_LIVE_ENTRIES) return `has ${MAX_LIVE_ENTRIES} entries, the most there may be. End its loop sooner, or do its parts in child runs`;
  if (bytes >= MAX_JOURNAL_BYTES) return `has saved ${bytes} bytes, and ${MAX_JOURNAL_BYTES} is the most. Put large output in files, or do its parts in child runs`;
  return undefined;
};

/** The longest a timer may last: ten years. One past this is a mistake, and its wake time would no longer compare as text. */
export const MAX_TIMER_MS = 10 * 365 * 86_400_000;

/** What a name has, in words. Names become journal keys and appear in the workbench, and none of these means anything to a search. */
export const ENTRY_NAME_HAS = "letters, digits, spaces and . _ - / # : @ + = ,";
export const EntryNameSchema = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[A-Za-z0-9](?:[A-Za-z0-9 ._\-/#:@+=,]{0,118}[A-Za-z0-9._\-/#:@+=,])?$/)),
);

/** What a workspace id has, in words. */
export const WORKSPACE_ID_HAS = "1 to 128 letters, digits and . _ - : @";

/**
 * The workspace that a run belongs to: the caller's own name for a tenant, a team or a project. Factorify gives it no
 * meaning: it keeps it with the run, hands it to the run's workflow and lists by it. A run without one belongs to none.
 */
export const WorkspaceIdSchema = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[A-Za-z0-9._:@-]{1,128}$/, { message: `A workspace id has ${WORKSPACE_ID_HAS}` })),
);

/** What a step failed with whose last attempt was lost with its worker. */
export const WORKER_LOST = "worker_lost";

/** Room can take hours to come back, and a run that waits for it has done nothing wrong. A day later its tries count after all. */
const NO_ROOM_LIMIT_MS = 86_400_000;
/** What a paid call fails with that a cap refused. The name of the cap follows. */
export const SPEND_REFUSED = "spend_refused:";
/** What a step fails with, and so its run, when the budget of the run's workspace is used up. It is not tried again. */
export const WORKSPACE_BUDGET_EXCEEDED = "workspace_budget_exceeded";
/** Whether a paid call was refused by a cap that counts anew each day, so that the run can go on tomorrow. */
export const isRefusedForToday = (signature: string): boolean => signature === `${SPEND_REFUSED}daily` || signature === `${SPEND_REFUSED}queue`;
/** Why somebody else was asked than a provider that is down to its reserve, or nobody was. Its id follows. */
export const AT_RESERVE = "provider_reserve_";
/** Whether nobody was asked, because only a reserve is left that is to be kept. */
export const isAtReserveSignature = (signature: string): boolean => signature.startsWith(AT_RESERVE);
/** How long a run waits before it looks again whether more than the reserve is left. */
export const RESERVE_PAUSE_MS = 1_800_000;
/** Whether it was decided that the run waits, for a new day or a new week. That uses up none of its tries, however long it takes. */
export const isHeldBack = (signature: string): boolean => isRefusedForToday(signature) || isAtReserveSignature(signature);
/** Whether a step was turned away before it did its work: there was no room for it, or it is held back. The run asks again, whoever else would try it again. */
export const isTurnedAway = (signature: string): boolean => isRateLimitSignature(signature) || isHeldBack(signature);
/** An attempt that failed for now, and whether its step had a cost by then. */
export interface FailedTry {
  readonly at: number;
  readonly signature?: string | undefined;
  readonly paid?: boolean | undefined;
}
/**
 * How many of a step's failed tries count against the limit, and since when it waits for room, while it does.
 * One that was paid for always counts, or a key could pay for the start of the same answer all day.
 */
export const triesUsed = (failed: ReadonlyArray<FailedTry>, now: number): { readonly used: number; readonly noRoomSince?: number } => {
  const others = failed.filter(({ signature = "", paid = false }) => paid || !isRateLimitSignature(signature));
  const noRoomSince = failed.find((each) => !others.includes(each))?.at;
  return noRoomSince === undefined || now - noRoomSince >= NO_ROOM_LIMIT_MS ? { used: failed.length } : { used: others.length, noRoomSince };
};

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

/**
 * The entry of the nth try that `Activity.retry` makes: `post`, `post#2`, `post#3`. Each keeps its own outcome, and to
 * whoever sends the run back or is paid for the work they are one activity.
 */
export const tryName = (activity: string, nth: number): string => (nth === 1 ? activity : `${activity}#${nth}`);
/** The name of the first try, for an entry that is called like a later one. */
export const firstTryOf = (name: string): string => name.replace(/(?<=[^#])#\d+$/, "");

const EntryKindSchema = Schema.Literals(["step", "eval", "review", "timer", "signal", "child"]);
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
  bytes: Schema.Finite,
});
export type Artifact = typeof ArtifactSchema.Type;

/** A folder that is kept in the bucket. */
export const StoredFolderSchema = Schema.Struct({
  /** Each of its files is at this address followed by its path in the folder. */
  uri: Schema.String,
  /** Where the list of its files is, with the size and the SHA-256 of each, and of its links what they point to. */
  manifest: Schema.String,
  files: Schema.Int,
  bytes: Schema.Finite,
  /** Whether it was removed from the machine it was on. */
  removed: Schema.Boolean,
});
export type StoredFolder = typeof StoredFolderSchema.Type;

/** Why an entry failed. `signature` is short and stable, for grouping; `message` is for a person. */
export const EntryErrorSchema = Schema.Struct({
  signature: Schema.String,
  message: Schema.String,
  /** What failed the workflow, by its name: a step, or anything it waited for. Absent when it was the workflow's own code. */
  step: Schema.optional(Schema.String),
  /** For a step: whether it said that the same work may succeed later. */
  retryable: Schema.optional(Schema.Boolean),
  /** The failure itself, when it has a type of the author's own: as that schema writes it, for the code that catches it. An older control plane leaves it out. */
  failure: Schema.optional(Schema.Json),
});
export type EntryError = typeof EntryErrorSchema.Type;
/** The signature of a value that came, but does not fit what the workflow wanted. */
export const VALUE_UNREADABLE = "value_unreadable";

/** How a finished entry ended, as the journal keeps it and a replay reads it. */
export const EntryOutcomeSchema = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), value: Schema.Json }),
  Schema.Struct({ ok: Schema.Literal(false), error: EntryErrorSchema }),
]);
export type EntryOutcome = typeof EntryOutcomeSchema.Type;

/** The score from which work passes when no rubric says so, in the control plane and in a test. */
export const DEFAULT_PASS_MARK = 85;

/** Whether a verdict passes the work: the score reaches the pass mark and nothing blocks it. */
export const passes = ({ score, blockers }: { readonly score: number; readonly blockers: number }, passMark: number): boolean =>
  score >= passMark && blockers === 0;

/** What a factory says about who approves its work, with the pass mark of the run. */
interface ReviewRule {
  readonly approvalMode?: string | null | undefined;
  readonly autoApproveMinScore?: number | null | undefined;
  readonly passMark: number;
}

/** Whether a person judges the work once it is done, so that neither a review nor a verdict stops a run. */
const isJudgedAfter = ({ approvalMode }: ReviewRule): boolean => approvalMode === "review_after";

/**
 * Whether a review passes by the factory's rule, with nobody asked. The factory's own minimum always counts;
 * the run's pass mark only for work that something scored.
 */
export const passesByRule = (rule: ReviewRule, verdict: { readonly score: number; readonly blockers: number } | undefined): boolean => {
  if (isJudgedAfter(rule)) return true;
  const mark = rule.autoApproveMinScore ?? (verdict ? rule.passMark : undefined);
  return rule.approvalMode === "auto_approve" && (mark === undefined || (verdict !== undefined && passes(verdict, mark)));
};

/** What a run fails with although its workflow ended well: its last verdict does not pass, and nobody approved the work since. */
export const turnedDown = (
  rule: ReviewRule,
  verdict: { readonly name: string; readonly score: number; readonly blockers: number; readonly approvedSince: boolean } | undefined,
): EntryError | undefined =>
  verdict === undefined || verdict.approvedSince || isJudgedAfter(rule) || passes(verdict, rule.passMark)
    ? undefined
    : {
        signature: "below_pass_mark",
        message: `"${verdict.name}" scored ${verdict.score} with ${verdict.blockers} blockers; the pass mark is ${rule.passMark} with none`,
      };

/** How the work did on one criterion of its rubric. An eval's value holds these when it was judged by criterion. */
export const CriterionResultSchema = Schema.Struct({
  /** The criterion's id in the rubric. */
  id: Schema.String,
  /** 0 to 100. */
  score: Schema.Finite,
  passed: Schema.Boolean,
  /** What the judge saw that decided it. */
  evidence: Schema.String,
});
export type CriterionResult = typeof CriterionResultSchema.Type;

const decodeCriteria = Schema.decodeUnknownOption(Schema.Struct({ criteria: Schema.Array(CriterionResultSchema) }));
/** How each criterion did in an eval's value; none when the work was judged as a whole. */
export const criteriaIn = (value: Schema.Json): ReadonlyArray<CriterionResult> =>
  Option.match(decodeCriteria(value), { onNone: () => [], onSome: ({ criteria }) => criteria });

/** Names a review page: the file `review/<page>.ts` of a vertical. */
const PageNameSchema = Schema.String.pipe(Schema.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/)));

/** The most characters the HTML and the CSS of a surface may take together when a workflow writes them out. A larger one is published as a file. */
export const MAX_SURFACE_CHARS = 262_144;

/**
 * A surface of a review's own, drawn where the workbench would show the run's media: HTML and CSS written out, or an
 * `.html` file that the run published, by the name it is kept under or its address. It runs in a frame that can reach
 * neither the workbench nor the network, and talks to the review through `review` (see `review/bridge.ts`).
 */
export const ReviewSurfaceSchema = Schema.Union([
  Schema.Struct({ html: Schema.String, css: Schema.optional(Schema.String) }),
  Schema.Struct({ file: Schema.String.pipe(Schema.check(Schema.isPattern(/\.html?$/i))) }),
]);
export type ReviewSurface = typeof ReviewSurfaceSchema.Type;

/** A surface as a workflow may ask for it, which is kept with the run: one that is written out has to be small. */
const AskedSurfaceSchema = ReviewSurfaceSchema.pipe(
  Schema.check(
    Schema.makeFilter((surface) => {
      const size = "html" in surface ? surface.html.length + (surface.css?.length ?? 0) : 0;
      return size > MAX_SURFACE_CHARS ? `The surface takes ${size} characters; the most is ${MAX_SURFACE_CHARS}. Publish it as an .html file instead` : undefined;
    }),
  ),
);

/** The types of file a person may attach to a run: pictures and films. */
export const ATTACHMENT_TYPES = ["image/png", "image/jpeg", "image/webp", "video/mp4", "video/webm"] as const;

/** The most characters a review page's own fields may take as JSON. */
const MAX_ANNOTATION_DATA_CHARS = 65_536;

/** What a review page asks for besides the verdict, such as scores or ticked faults. Every page has fields of its own. */
export const AnnotationDataSchema = Schema.JsonObject.pipe(
  Schema.check(
    Schema.makeFilter((data) => {
      const size = JSON.stringify(data).length;
      return size > MAX_ANNOTATION_DATA_CHARS ? `The page's own fields take ${size} characters; the most is ${MAX_ANNOTATION_DATA_CHARS}` : undefined;
    }),
  ),
);

/** The most pictures and films that go with one answer. */
export const MAX_REVIEW_ATTACHMENTS = 20;

/**
 * A picture or a film that a reviewer attached to what they say. It is an artifact of the run, uploaded to it before the
 * answer. Of what a reviewer sends only `artifactId` is believed: the control plane looks up the rest.
 */
export const ReviewAttachmentSchema = Schema.Struct({
  artifactId: Schema.String,
  /** The name it is kept under, which is also the one it is served by. */
  name: Schema.String,
  mimeType: Schema.String,
  /** Where the workbench loads it from, on the control plane. */
  url: Schema.String,
  bytes: Schema.Finite,
  sha256: Schema.String,
});
export type ReviewAttachment = typeof ReviewAttachmentSchema.Type;

/** What a reviewer can say with any answer. */
export const RemarksSchema = Schema.Struct({
  note: Schema.optional(Schema.String),
  tags: Schema.optional(Schema.Array(Schema.String)),
  data: Schema.optional(AnnotationDataSchema),
  /** Pictures and films that show what is meant. */
  attachments: Schema.optional(Schema.Array(ReviewAttachmentSchema).pipe(Schema.check(Schema.isMaxLength(MAX_REVIEW_ATTACHMENTS)))),
});
export type Remarks = typeof RemarksSchema.Type;

/** What a review resolves to. */
export const ReviewValueSchema = Schema.Struct({
  by: Schema.String,
  ...RemarksSchema.fields,
  /** True when the factory's approval rule passed the work without a person. */
  automatic: Schema.Boolean,
});
export type ReviewValue = typeof ReviewValueSchema.Type;

/** What a person or a check asked for when the run was sent back to a step. */
const FeedbackSchema = Schema.Struct({
  /** The step the run went back to; only it is given the note. */
  step: Schema.String,
  ...RemarksSchema.fields,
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
  /** The id of that arm, or "default" for a run that has none. An older control plane leaves it out. */
  armId: Schema.optional(Schema.String),
  /** The rubric's criteria, as the JSON text its factory gave. */
  rubric: Schema.optional(Schema.String),
  passMark: Schema.Finite,
  /** The workspace that the run belongs to. Absent when it belongs to none, and from an older control plane. */
  workspaceId: Schema.optional(Schema.String),
  /** Every finished entry, in the order they finished. */
  finished: Schema.Array(Schema.Struct({ name: Schema.String, kind: EntryKindSchema, outcome: EntryOutcomeSchema })),
  /** What the run was last sent back with. For workers that do not read it from the answer to a step's start. */
  feedback: Schema.optional(FeedbackSchema),
});
export type OpenRun = typeof OpenRunSchema.Type;

// Steps.

/**
 * Sent with a new entry when the workflow has not asked for something this run once finished: the first
 * such entry. The code has then changed in a way its run does not fit, and may do that work again.
 */
const InsteadOf = { insteadOf: Schema.optional(EntryNameSchema) };

export const StartStepInputSchema = Schema.Struct({
  ...Lease,
  ...InsteadOf,
  name: EntryNameSchema,
  kind: Schema.Literals(["step", "eval"]),
  /**
   * The capabilities it needs, such as "gpu" and "agent:claude". Told now, because a worker that is killed says nothing
   * more. Absent from an older worker.
   */
  needs: Schema.optional(Schema.Array(Schema.String)),
  /** What it uses up by the queues of its worker: "gpu", "general" for processor and memory, "provider" for a limit elsewhere. */
  resources: Schema.optional(Schema.Array(Schema.String)),
});
export type StartStepInput = typeof StartStepInputSchema.Type;

/**
 * The cap that leaves the run the least now, and what the run may have cost in all to stay within it. The last two are
 * of the budget of the run's workspace: what one run of it may cost, and what all of them may in a month.
 */
export const RunSpendLimitSchema = Schema.Struct({ cap: Schema.Literals(["per-run", "daily", "queue", "workspace-run", "workspace-month"]), millicents: Schema.Finite });
export type RunSpendLimit = typeof RunSpendLimitSchema.Type;

export const StartStepReplySchema = Schema.Union([
  /** Do the work. */
  Schema.Struct({
    next: Schema.Literal("run"),
    /** What the run has cost so far. */
    runSpentMillicents: Schema.Finite,
    /** Absent while no cap is set. */
    spendLimit: Schema.optionalKey(RunSpendLimitSchema),
    /**
     * The providers that a key has paid within what those caps count, and that never named a price. Absent when there
     * are none, and from an older control plane.
     */
    unpriced: Schema.optionalKey(Schema.Array(Schema.String)),
    /** An earlier attempt started this step and did not finish it. */
    startedBefore: Schema.optional(Schema.Boolean),
    /** What the step was sent back with, until it finishes well. */
    feedback: Schema.optional(FeedbackSchema),
  }),
  /** The step had already finished. */
  Schema.Struct({ next: Schema.Literal("finished"), outcome: EntryOutcomeSchema }),
  /** The run's cancellation was requested. */
  Schema.Struct({ next: Schema.Literal("cancel") }),
]);
export type StartStepReply = typeof StartStepReplySchema.Type;

/** Which model answers, where, and how it is set. */
export const AnswererSchema = Schema.Struct({
  /** The provider instance that answers. */
  instanceId: Schema.String,
  /** The instance's default model when absent. */
  model: Schema.optionalKey(Schema.String),
  /** The model's own level when absent. */
  reasoning: Schema.optionalKey(ReasoningLevelSchema),
  options: Schema.optionalKey(TurnSettingsSchema),
});
export type Answerer = typeof AnswererSchema.Type;

/** Who answers a question, with every setting decided. */
export const AgentChoiceSchema = Schema.Struct({
  /** The name of the agent, when the question was for one that has a name. */
  agent: Schema.optionalKey(Schema.String),
  ...AnswererSchema.fields,
});
export type AgentChoice = typeof AgentChoiceSchema.Type;

/** The one who was meant to answer, for whom a fallback did, and the signature of what that one failed with. */
export const StoodInForSchema = Schema.Struct({ ...AnswererSchema.fields, because: Schema.String });
export type StoodInFor = typeof StoodInForSchema.Type;
/** On whatever tells of an answer. Absent when nobody stood in. */
const StandsInFor = { standsInFor: Schema.optionalKey(StoodInForSchema) };

/** Who a step asked. */
export const AskedAgentSchema = Schema.Struct({
  ...AgentChoiceSchema.fields,
  ...StandsInFor,
  /** The signature of what it failed with. Absent when it answered, and from an older worker. */
  failedWith: Schema.optionalKey(Schema.String),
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
  ...StandsInFor,
  /** Who carries it on when its holder has no room left, in this order. */
  fallbacks: Schema.optionalKey(Schema.Array(AnswererSchema)),
  sessionId: Schema.String,
  /** The place of the answer in the session. Messages after it are not part of the thread. */
  turn: Schema.Int,
});
export type AgentThread = typeof AgentThreadSchema.Type;

const STANDING = ":standing";
/** The session in which a run goes on with a conversation that outlasts it. */
export const standingSessionId = (runId: string): string => `${runId}${STANDING}`;
/** The run of such a session. */
export const runOfStanding = (sessionId: string): string | undefined => (sessionId.endsWith(STANDING) ? sessionId.slice(0, -STANDING.length) : undefined);

/** What an agent's step saves: the answer, and the conversation that a later step can carry on. */
export const SavedAnswerSchema = Schema.Struct({ value: Schema.Json, thread: AgentThreadSchema });
const savedAnswer = Schema.decodeUnknownOption(SavedAnswerSchema);

/** A step's value for a person or a prompt: of an agent's, only the answer. */
export const answerIn = (value: Schema.Json): Schema.Json => Option.match(savedAnswer(value), { onNone: () => value, onSome: (saved) => saved.value });

/** Text that says something, without the spaces around it. */
const FilledText = Schema.Trim.pipe(Schema.check(Schema.isNonEmpty()));

/** A moment in time. It is kept in UTC and in one form however it was written, so that two of them compare as text. */
export const MomentSchema = Schema.DateTimeUtcFromString.pipe(Schema.decodeTo(Schema.flip(Schema.DateTimeUtcFromString)));

/** What something in another system is found by: the system, what it is there, and its id there. */
export const ExternalRefKeySchema = Schema.Struct({ system: FilledText, kind: FilledText, externalId: FilledText });
export type ExternalRefKey = typeof ExternalRefKeySchema.Type;

/** Something a run made in another system, such as an article or a message. */
export const PublishedRefSchema = Schema.Struct({
  ...ExternalRefKeySchema.fields,
  url: Schema.optionalKey(Schema.Trim),
  publishedAt: MomentSchema,
});
export type PublishedRef = typeof PublishedRefSchema.Type;

/**
 * What one answer of an agent used, or one program that was to buy something and did not say what it paid. It is told
 * whoever pays, so it is no cost of the run: that is `costMillicents`, and a cap counts nothing else.
 */
export const StepUsageSchema = Schema.Struct({
  providerId: Schema.String,
  /** The model that answered, or else the one that was asked. */
  model: Schema.optionalKey(Schema.String),
  /** A key is billed by use. `none` is a service that asks for nothing, and `unknown` a program that has its own way in. */
  authMode: Schema.Literals(["api_key", "oauth", "none", "unknown"]),
  /** Whether it ended well. One that did not may have been cut short before it named a price. */
  ok: Schema.Boolean,
  /** What it is worth by its provider's own word. Absent when it named no price, which does not make it free. */
  listPriceMillicents: Schema.optionalKey(Schema.Finite),
  tokens: Schema.optionalKey(TokensByKindSchema),
  durationMs: Schema.Finite,
});
export type StepUsage = typeof StepUsageSchema.Type;

/** The most parts that one step tells of. What comes after them is not kept. */
export const MAX_STEP_PARTS = 200;

/**
 * A part of a step's work that took time of its own and that nobody sees from outside: a render, a check, a program,
 * a picture. It says how long things take and where they fail, and changes nothing of the run.
 */
export const StepPartSchema = Schema.Struct({
  /** What kind of work it is, such as "render". Figures are told by this. */
  kind: FilledText,
  /** Which one of that kind within the step, where a step has several. */
  name: Schema.optionalKey(FilledText),
  ok: Schema.Boolean,
  /** How long it took, without the time that it waited. */
  durationMs: Schema.Finite,
  /** How long it waited before it began, as for a place on the machine. Absent when it did not wait or nobody measured it. */
  waitedMs: Schema.optionalKey(Schema.Finite),
  /** True when what was kept of earlier work answered, and nothing was done. */
  cached: Schema.optionalKey(Schema.Boolean),
  /** Which try of this work it was within the step, from 1. */
  attempt: Schema.optionalKey(Schema.Finite),
  /** The program that did it, where one did. */
  program: Schema.optionalKey(FilledText),
  /** The model that did it, where one did. */
  model: Schema.optionalKey(FilledText),
  /** Of a failure, its cause as a short code. */
  errorSignature: Schema.optionalKey(FilledText),
});
export type StepPart = typeof StepPartSchema.Type;

/** In the order they ended. Absent from an older worker. */
const Used = { usage: Schema.optional(Schema.Array(StepUsageSchema)) };

export const FinishStepInputSchema = Schema.Struct({
  ...Lease,
  name: EntryNameSchema,
  kind: Schema.Literals(["step", "eval"]),
  outcome: EntryOutcomeSchema,
  /** For a failure: whether the same step may succeed later (a provider outage, not bad input). */
  retryable: Schema.optional(Schema.Boolean),
  durationMs: Schema.Finite,
  costMillicents: Schema.optional(Schema.Finite),
  providerId: Schema.optional(Schema.String),
  sessionId: Schema.optional(Schema.String),
  /** Who the step asked, with the settings they were given: one for each question, in order. */
  agents: Schema.optional(Schema.Array(AskedAgentSchema)),
  /** The file the step published, if any. */
  artifact: Schema.optional(ArtifactSchema),
  /** External refs published by this step, saved in the same transaction as the step outcome. */
  refs: Schema.optional(Schema.Array(PublishedRefSchema)),
  /** For an eval step: its verdict on the run's work. */
  score: Schema.optional(Schema.Finite),
  blockers: Schema.optional(Schema.Finite),
  /** The parts of its work that the step told of, in the order they ended. Absent from an older worker. */
  parts: Schema.optional(Schema.Array(StepPartSchema)),
  ...Used,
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
 * What a step had cost and used, and how long it had run, when it was stopped before it ended: a sibling
 * failed, a race was lost, or the attempt is over. It has no outcome, so nothing else about it is saved.
 */
export const StopStepInputSchema = Schema.Struct({
  ...Lease,
  name: EntryNameSchema,
  costMillicents: Schema.Finite,
  providerId: Schema.optional(Schema.String),
  /** Absent from an older worker. */
  durationMs: Schema.optional(Schema.Finite),
  ...Used,
});
export type StopStepInput = typeof StopStepInputSchema.Type;
/** `recorded` is false when this attempt's cost of the step was recorded before. */
export const StopStepReplySchema = Schema.Struct({ recorded: Schema.Boolean });
export type StopStepReply = typeof StopStepReplySchema.Type;

// Waits: anything the run may have to be put down for.

/**
 * What a child run does when its parent ends first (INV-DUR-026): `terminate` ends it at once, `request_cancel`
 * cancels it as a person would, and `abandon` leaves it, and everything below it, running.
 */
export const PARENT_CLOSE_POLICIES = ["terminate", "request_cancel", "abandon"] as const;
export type ParentClosePolicy = (typeof PARENT_CLOSE_POLICIES)[number];

/** The signal that a reviewer's decision is sent as. A workflow's own signals may not have its name. */
export const HUMAN_APPROVAL_SIGNAL = "human_approval";

export const WaitSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("review"),
    name: EntryNameSchema,
    /** Where a rewind that names no step goes; the step before the review when absent. */
    rewindTo: Schema.optional(EntryNameSchema),
    /** What the reviewer is asked to look at. */
    show: Schema.optional(Schema.Json),
    /** The page it is reviewed on; the factory's own when absent. */
    page: Schema.optional(PageNameSchema),
    /** A surface of its own to judge the work on, in place of the run's media. */
    surface: Schema.optional(AskedSurfaceSchema),
  }),
  Schema.Struct({ kind: Schema.Literal("timer"), name: EntryNameSchema, durationMs: Schema.Finite }),
  Schema.Struct({
    kind: Schema.Literal("signal"),
    name: EntryNameSchema,
    /** What value the workflow can read. Any is taken when absent. */
    accepts: Schema.optional(AcceptedValueSchema),
  }),
  Schema.Struct({
    kind: Schema.Literal("child"),
    name: EntryNameSchema,
    factoryId: Schema.String,
    title: Schema.String,
    input: Schema.Json,
    armId: Schema.optional(Schema.String),
    /** By the control plane's settings when absent. */
    parentClosePolicy: Schema.optional(Schema.Literals(PARENT_CLOSE_POLICIES)),
    /** The workspace of the child. That of its parent when absent. */
    workspaceId: Schema.optional(Schema.String),
  }),
]);
export type Wait = typeof WaitSchema.Type;

/**
 * Ask for a wait's answer. The first call starts it: it sets the timer, starts the child run, or lets
 * the factory's rule approve the review. Asking again changes nothing.
 */
export const AskWaitInputSchema = Schema.Struct({ ...Lease, ...InsteadOf, wait: WaitSchema });
export type AskWaitInput = typeof AskWaitInputSchema.Type;

export const AskWaitReplySchema = Schema.Union([
  Schema.Struct({ state: Schema.Literal("ready"), outcome: EntryOutcomeSchema }),
  Schema.Struct({ state: Schema.Literal("waiting") }),
  /** The run is to be cancelled, so nothing was started. */
  Schema.Struct({ state: Schema.Literal("cancelled") }),
]);
export type AskWaitReply = typeof AskWaitReplySchema.Type;

// Letting go of the run, once nothing it started is still going on.

export const LeaveRunInputSchema = Schema.Struct({
  ...Lease,
  because: Schema.Union([
    /** Every branch waits. The run wakes when any of these is ready; at once if one already is. */
    Schema.Struct({ reason: Schema.Literal("waiting"), names: Schema.Array(EntryNameSchema) }),
    /** The next step needs a worker with these capabilities. Any worker may go on once one of the `waits` beside it is ready; at once if one already is. */
    Schema.Struct({
      reason: Schema.Literal("elsewhere"),
      step: EntryNameSchema,
      needs: Schema.Array(Schema.String),
      waits: Schema.optional(Schema.Array(EntryNameSchema)),
    }),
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
  /** Signals the workflow asked for and stopped waiting for, such as one that lost a race. The run then says which of them came all the same. */
  signalsGivenUp: Schema.optional(Schema.Array(EntryNameSchema)),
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
  durationMs: Schema.NullOr(Schema.Finite),
  costMillicents: Schema.NullOr(Schema.Finite),
  score: Schema.NullOr(Schema.Finite),
  blockers: Schema.NullOr(Schema.Finite),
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

// What a review page is given, and what everyone's annotations look like.

/** What a person says of a run by itself. `rewind` sends it back; `note` says something without judging it. */
export const ReviewVerdictSchema = Schema.Literals(["good", "bad", "rewind", "note"]);

/** The last three say how a run did beside another one. */
export const AnnotationVerdictSchema = Schema.Literals([...ReviewVerdictSchema.literals, "better", "worse", "same"]);
export type AnnotationVerdict = typeof AnnotationVerdictSchema.Type;

/** Something a person said about a run. All of them have this shape; `data` differs with the page it was said on. */
export const AnnotationSchema = Schema.Struct({
  id: Schema.String,
  runId: Schema.String,
  runTitle: Schema.String,
  factoryId: Schema.String,
  verdict: AnnotationVerdictSchema,
  reviewer: Schema.String,
  note: Schema.NullOr(Schema.String),
  tags: Schema.Array(Schema.String),
  /** The review it was given at; null outside one. */
  review: Schema.NullOr(Schema.String),
  data: Schema.JsonObject,
  /** The pictures and films that were attached to it. */
  attachments: Schema.Array(ReviewAttachmentSchema),
  /** Whether the judge had passed the run; null when nothing had judged it. */
  judgePassed: Schema.NullOr(Schema.Boolean),
  /** The comparison it was given in; null outside one. */
  comparison: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
});
export type Annotation = typeof AnnotationSchema.Type;

/** A file a run published. */
const ReviewFileSchema = Schema.Struct({
  name: Schema.String,
  /** Where the workbench loads it from. */
  url: Schema.String,
  mimeType: Schema.String,
  bytes: Schema.Finite,
  /** The step that published it; null for the run's own result. */
  step: Schema.NullOr(Schema.String),
  /** What the worker measured of a film, picture or sound. */
  width: Schema.NullOr(Schema.Finite),
  height: Schema.NullOr(Schema.Finite),
  seconds: Schema.NullOr(Schema.Finite),
});
export type ReviewFile = typeof ReviewFileSchema.Type;

/** A step or a verdict of the run that still counts. */
const ReviewStepSchema = Schema.Struct({
  name: Schema.String,
  kind: EntryKindSchema,
  /** What it made. An agent's is its answer alone. Null when it failed. */
  value: Schema.Json,
  error: Schema.NullOr(EntryErrorSchema),
  score: Schema.NullOr(Schema.Finite),
  blockers: Schema.NullOr(Schema.Finite),
  /** How each criterion of the rubric did, when it was judged by criterion. */
  criteria: Schema.Array(CriterionResultSchema),
});
export type ReviewStep = typeof ReviewStepSchema.Type;

/** `single` shows one result at a time. `blind-comparison` shows two of the same title, and says which is which only after the answer. */
export const ReviewModeSchema = Schema.Literals(["single", "blind-comparison"]);

/** The settings of a factory's review page. Its vertical supplies them, and a person can change them in the workbench. */
export const ReviewSettingsSchema = Schema.Struct({
  /** `single` where it was saved before there was another. */
  mode: ReviewModeSchema.pipe(Schema.withDecodingDefaultKey(Effect.succeed("single"))),
  /** Tags a reviewer can add with one click. */
  quickTags: Schema.Array(Schema.String),
  /** Films and sounds play by themselves. */
  autoPlay: Schema.Boolean,
  /** The next run is shown after an answer. */
  autoAdvance: Schema.Boolean,
});
export type ReviewSettings = typeof ReviewSettingsSchema.Type;

export const DEFAULT_REVIEW_SETTINGS: ReviewSettings = { mode: "single", quickTags: [], autoPlay: true, autoAdvance: true };

/** Everything a person needs to judge a run. */
export const ReviewSubjectSchema = Schema.Struct({
  run: Schema.Struct({
    id: Schema.String,
    factoryId: Schema.String,
    title: Schema.String,
    status: Schema.String,
    /** A run that has ended can still be judged, but no longer sent back. */
    ended: Schema.Boolean,
    armId: Schema.String,
    input: Schema.Json,
    /** Its latest score, 0 to 100. */
    score: Schema.NullOr(Schema.Finite),
    createdAt: Schema.String,
    /** The workspace that it belongs to. Absent when it belongs to none. */
    workspaceId: Schema.optionalKey(Schema.String),
  }),
  /** The page the workflow asks for; null for the factory's own. */
  page: Schema.NullOr(Schema.String),
  /** What the workflow asks the reviewer to look at: `show` of the review that waits, or else of the last one. Null when there is none. */
  show: Schema.Json,
  /** The surface the workflow has it judged on, of the same review as `show`; null for the run's media. */
  surface: Schema.NullOr(ReviewSurfaceSchema),
  /** The review that waits for an answer; null when none does. */
  review: Schema.NullOr(
    Schema.Struct({
      approvalId: Schema.String,
      name: Schema.String,
      /** The steps the run can go back to, in the order they finished. */
      steps: Schema.Array(Schema.String),
      /** The one it goes back to when the reviewer names none. */
      sendsBackTo: Schema.NullOr(Schema.String),
    }),
  ),
  /** What the run has finished, in order. */
  steps: Schema.Array(ReviewStepSchema),
  /** Every file it published, oldest first. */
  files: Schema.Array(ReviewFileSchema),
  /** What to look at first: its film, its sound, or its pictures in order. Empty when it made none. */
  main: Schema.Array(ReviewFileSchema),
  /** Another result of its title that is at the same point, to compare it with. Null when there is none, or a person has compared them. */
  compareWith: Schema.NullOr(Schema.String),
  /** How many others of its title are still being made. */
  stillMaking: Schema.Int,
  /** What people said about it so far, newest first. */
  annotations: Schema.Array(AnnotationSchema),
  settings: ReviewSettingsSchema,
});
export type ReviewSubject = typeof ReviewSubjectSchema.Type;

// Two results side by side, for a person who is not told which is which until they have answered.

export const SideSchema = Schema.Literals(["a", "b"]);
export type Side = typeof SideSchema.Type;

/** Which of the two is better; `same` when there is no telling. */
export const PreferenceSchema = Schema.Literals(["a", "b", "same"]);
export type Preference = typeof PreferenceSchema.Type;

/** One of the two results. Nothing in it says which run it is, how it was made or what anybody thought of it. */
const ComparedResultSchema = Schema.Struct({
  /** Its film, its sound or its pictures, under names of their own: "A", or "A 1" and "A 2". */
  files: Schema.Array(ReviewFileSchema.mapFields(({ name, url, mimeType }) => ({ name, url, mimeType }))),
  /** What the workflow shows of it, or else what its last step made when it has no files, without what names a file or a run. */
  show: Schema.Json,
});
export type ComparedResult = typeof ComparedResultSchema.Type;

/** What one of the two turns out to be. */
const ComparedRunSchema = Schema.Struct({
  id: Schema.String,
  status: Schema.String,
  ended: Schema.Boolean,
  armId: Schema.String,
  /** The version of its factory; null for a run from before runs kept it. */
  version: Schema.NullOr(Schema.String),
  score: Schema.NullOr(Schema.Finite),
  costMillicents: Schema.Finite,
  createdAt: Schema.String,
  /** The review that waits for an answer; null when none does, or the run came to it after the two were compared. */
  approvalId: Schema.NullOr(Schema.String),
  /** What a person thought of it by itself; null when nobody has judged it. */
  verdict: Schema.NullOr(Schema.String),
  /** It has gone on since the two were put side by side, so what was said of it may not be true of what it is now. */
  wentOn: Schema.Boolean,
});
export type ComparedRun = typeof ComparedRunSchema.Type;

export const ComparisonOutcomeSchema = Schema.Struct({
  better: PreferenceSchema,
  reviewer: Schema.String,
  answeredAt: Schema.String,
  a: ComparedRunSchema,
  b: ComparedRunSchema,
  /** What they were asked for and made with, where it is not the same: `input.topic` or `settings.agents.writer.model`. */
  differences: Schema.Array(Schema.Struct({ name: Schema.String, a: Schema.Json, b: Schema.Json })),
  /** How many other results of the title a person has yet to judge. */
  toJudge: Schema.Int,
});
export type ComparisonOutcome = typeof ComparisonOutcomeSchema.Type;

export const ComparisonSchema = Schema.Struct({
  id: Schema.String,
  factoryId: Schema.String,
  /** The title of both; null when each has its own. */
  title: Schema.NullOr(Schema.String),
  /** The page the workflow asks for; null for the factory's own. */
  page: Schema.NullOr(Schema.String),
  /** What both were asked for. */
  input: Schema.Json,
  a: ComparedResultSchema,
  b: ComparedResultSchema,
  settings: ReviewSettingsSchema,
  /** Which is which, and what the reviewer said. Null until they have answered. */
  outcome: Schema.NullOr(ComparisonOutcomeSchema),
});
export type Comparison = typeof ComparisonSchema.Type;

/** How often the results of two arms, or of two versions of a factory, were each preferred over the other's. */
export const ContestSchema = Schema.Struct({
  factoryId: Schema.String,
  by: Schema.Literals(["arm", "version"]),
  /** The one that was preferred more often. */
  one: Schema.String,
  other: Schema.String,
  oneBetter: Schema.Int,
  otherBetter: Schema.Int,
  same: Schema.Int,
  /** How likely chance alone is to give a count this uneven: 1 when nothing sets them apart. */
  chance: Schema.Finite,
});
export type Contest = typeof ContestSchema.Type;
