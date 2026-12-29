/** What is sent to a run from outside: a child to start, a signal, a decision, a remark, a number or a finding. */
import { Schema } from "effect";
import { ATTACHMENT_TYPES, MomentSchema, PARENT_CLOSE_POLICIES, RemarksSchema, WorkspaceIdSchema } from "@factorify/sdk/protocol";
import { RunPrioritySchema } from "./run-status";

/**
 * Opt-in execution timeout in seconds, as Temporal's WorkflowExecutionTimeout: the run ends
 * timed_out once this long has passed since its creation (or latest resume), whatever it is doing.
 * Absent: the run may run and wait for as long as it takes.
 */
export const ExecutionTimeoutSecSchema = Schema.optional(Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0))));

export const ChildWorkflowSpawnInputSchema = Schema.Struct({
  parentStageId: Schema.String,
  factoryId: Schema.String,
  queueId: Schema.optional(Schema.String),
  armId: Schema.optional(Schema.String),
  priority: Schema.optional(RunPrioritySchema),
  /** The child's id; one is generated when absent. */
  runId: Schema.optional(Schema.String),
  title: Schema.String,
  payloadJson: Schema.String,
  /** What the child does when this parent closes first; config [runs] parent_close_policy when absent. */
  parentClosePolicy: Schema.optional(Schema.Literals(PARENT_CLOSE_POLICIES)),
  executionTimeoutSec: ExecutionTimeoutSecSchema,
  /** The workspace of the child; that of its parent when absent. */
  workspaceId: Schema.optional(WorkspaceIdSchema),
});
export type ChildWorkflowSpawnInput = typeof ChildWorkflowSpawnInputSchema.Type;

export const SendWorkflowSignalInputSchema = Schema.Struct({
  signalName: Schema.String,
  payloadJson: Schema.optional(Schema.String),
  sender: Schema.optional(Schema.String),
  note: Schema.optional(Schema.String),
  stageId: Schema.optional(Schema.String),
  wakeRun: Schema.optional(Schema.Boolean),
  /** The client's id for this send: retrying with the same id returns the first signal and writes nothing. */
  requestId: Schema.optional(Schema.String),
});
export type SendWorkflowSignalInput = typeof SendWorkflowSignalInputSchema.Type;

/** A reviewer's answer to a gate, with what the review page asked for besides. */
export const ApprovalResolveInputSchema = Schema.Struct({
  decision: Schema.Literals(["approved", "rejected", "rewind"]),
  reviewer: Schema.String,
  /** The step a rewind goes back to; without one, where the review says, else the step before it. */
  rewindToStage: Schema.optional(Schema.String),
  ...RemarksSchema.fields,
});
export type ApprovalDecision = typeof ApprovalResolveInputSchema.Type;

/** What a person says about a run without answering a review of it. */
export const AnnotationCreateInputSchema = Schema.Struct({
  runId: Schema.String,
  /** The run's factory. */
  factoryId: Schema.String,
  /** `note` says something without judging the run, so it can be given at any time. */
  verdict: Schema.Literals(["good", "bad", "note"]),
  reviewer: Schema.String,
  ...RemarksSchema.fields,
});
export type RunRemark = typeof AnnotationCreateInputSchema.Type;

export const MetricIngestInputSchema = Schema.Struct({
  metricKey: Schema.String,
  value: Schema.Finite,
  unit: Schema.Literals(["count", "ratio", "percent", "seconds", "currency", "score"]),
  source: Schema.Literals(["manual", "export", "webhook", "api", "website", "connector"]),
  observedAt: Schema.optional(MomentSchema),
  lagHours: Schema.optional(Schema.Finite),
  tagsJson: Schema.optional(Schema.String),
});
export type RunMetricInput = typeof MetricIngestInputSchema.Type;

export const EnrichmentUpsertInputSchema = Schema.Struct({
  enricherId: Schema.String,
  schemaVersion: Schema.optional(Schema.String),
  artifactSha256: Schema.optional(Schema.String),
  transcriptText: Schema.optional(Schema.String),
  tags: Schema.optional(Schema.Array(Schema.String)),
  itemsJson: Schema.optional(Schema.String),
  featuresJson: Schema.optional(Schema.String),
});
export type RunEnrichmentInput = typeof EnrichmentUpsertInputSchema.Type;

const ENDINGS: Readonly<Record<(typeof ATTACHMENT_TYPES)[number], string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
};

/** The types of file a person may attach to a run, and the ending each is kept with. */
export const ATTACHMENT_ENDINGS: ReadonlyMap<string, string> = new Map(Object.entries(ENDINGS));
