import { AGENT_PROTOCOLS, LEGACY_ANTIGRAVITY_PROTOCOL } from "@tx-agent-kit/provider-registry/catalog";
import { Schema } from "effect";

/** The protocols of the built-in providers. "acp" is still taken from callers older than agy-stream-json, and stored as that. */
export const AgentProtocolSchema = Schema.Literals([...AGENT_PROTOCOLS, LEGACY_ANTIGRAVITY_PROTOCOL]);

export const AttachmentRefSchema = Schema.Struct({
  artifactId: Schema.String,
  mimeType: Schema.String,
  filename: Schema.String,
  mediaUrl: Schema.String,
  bytes: Schema.Number,
  sha256: Schema.String,
});
export type AttachmentRef = typeof AttachmentRefSchema.Type;

export const QueueCreateInputSchema = Schema.Struct({
  id: Schema.String,
  kind: Schema.optional(Schema.Literals(["intake", "resource"])),
  maxConcurrency: Schema.optional(Schema.Number),
  priorityPolicy: Schema.optional(Schema.Literals(["fifo", "priority", "deadline"])),
  spendCapMillicents: Schema.optional(Schema.NullOr(Schema.Number)),
});
export type QueueCreateInput = typeof QueueCreateInputSchema.Type;

export const ChildWorkflowSpawnInputSchema = Schema.Struct({
  parentStageId: Schema.String,
  factoryId: Schema.String,
  queueId: Schema.optional(Schema.String),
  armId: Schema.optional(Schema.String),
  priority: Schema.optional(Schema.Literals(["high", "normal", "low"])),
  runId: Schema.optional(Schema.String),
  title: Schema.String,
  payloadJson: Schema.String,
  allowDuplicate: Schema.optional(Schema.Boolean),
  /** What the child does when this parent closes first; config [runs] parent_close_policy when absent. */
  parentClosePolicy: Schema.optional(Schema.Literals(["terminate", "request_cancel", "abandon"])),
  /**
   * Opt-in execution timeout in seconds, as Temporal's WorkflowExecutionTimeout: the run ends
   * timed_out once this long has passed since its creation (or latest resume), whatever it is doing.
   * Absent: the run may run and wait for as long as it takes.
   */
  executionTimeoutSec: Schema.optional(Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0)))),
});
export type ChildWorkflowSpawnInput = typeof ChildWorkflowSpawnInputSchema.Type;

export const RunActivityUpsertInputSchema = Schema.Struct({
  activityId: Schema.optional(Schema.String),
  stageId: Schema.String,
  activityName: Schema.String,
  activityKind: Schema.optional(
    Schema.Literals(["activity", "agent", "child_workflow", "approval", "timer"]),
  ),
  /** The run attempt from claim: only the worker holding that attempt's lease may record. */
  attempt: Schema.Number,
  status: Schema.Literals([
    "scheduled",
    "running",
    "completed",
    "failed",
    "cancelled",
    "timed_out",
  ]),
  workerId: Schema.String,
  sessionId: Schema.optional(Schema.String),
  childRunId: Schema.optional(Schema.String),
  idempotencyKey: Schema.optional(Schema.String),
  scheduledAt: Schema.optional(Schema.String),
  startedAt: Schema.optional(Schema.String),
  completedAt: Schema.optional(Schema.String),
  durationMs: Schema.optional(Schema.Number),
  inputJson: Schema.optional(Schema.String),
  outputJson: Schema.optional(Schema.String),
  failureJson: Schema.optional(Schema.String),
  costMillicents: Schema.optional(Schema.Number),
});
export type RunActivityUpsertInput = typeof RunActivityUpsertInputSchema.Type;

export const AgentMessageCreateInputSchema = Schema.Struct({
  sessionId: Schema.String,
  stageId: Schema.String,
  role: Schema.Literals(["user", "assistant", "system", "tool"]),
  mode: Schema.optional(Schema.Literals(["normal", "resume", "fork"])),
  contentText: Schema.String,
  attachmentIds: Schema.optional(Schema.Array(Schema.String)),
  metadataJson: Schema.optional(Schema.String),
});
export type AgentMessageCreateInput = typeof AgentMessageCreateInputSchema.Type;

export const RunResumeInputSchema = Schema.Struct({
  /** The stage or workflow step to go back to. A run of stages must name one; a typed workflow without one carries on where it failed. */
  fromStage: Schema.optional(Schema.String),
  invalidateDownstream: Schema.optional(Schema.Boolean),
  note: Schema.optional(Schema.String),
  nodeInputsJson: Schema.optional(Schema.String),
  mode: Schema.optional(Schema.Literals(["resume", "fork"])),
  prompt: Schema.optional(Schema.String),
  attachmentIds: Schema.optional(Schema.Array(Schema.String)),
  sessionId: Schema.optional(Schema.String),
  forkFromTurn: Schema.optional(Schema.Number),
  protocol: Schema.optional(AgentProtocolSchema),
  providerId: Schema.optional(Schema.String),
});
export type RunResumeInput = typeof RunResumeInputSchema.Type;

/** Cancelling or terminating a run: who asks (recorded in the run event and the audit log) and why. */
export const RunControlInputSchema = Schema.Struct({
  actor: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
});
export type RunControlInput = typeof RunControlInputSchema.Type;

export const ProviderQuotaUpsertInputSchema = Schema.Struct({
  providerId: Schema.String,
  weeklyRemainingPct: Schema.Number,
  windowRemainingPct: Schema.optional(Schema.Number),
  /** Omitted: keep the stored reset time (a new provider gets now + 7 days). */
  weeklyResetAt: Schema.optional(Schema.String),
  reserveFloorPct: Schema.optional(Schema.Number),
});
export type ProviderQuotaUpsertInput = typeof ProviderQuotaUpsertInputSchema.Type;

export const AgentStreamItemTypeSchema = Schema.Literals([
  "reasoning",
  "command_execution",
  "file_change",
  "mcp_tool_call",
  "dynamic_tool_call",
  "collab_agent_tool_call",
  "web_search",
  "image_view",
  "message_delta",
  "approval_request",
  "context_compaction",
  "token_usage",
]);

export const AgentStreamItemStatusSchema = Schema.Literals([
  "inProgress",
  "completed",
  "failed",
  "declined",
]);

export const AgentStreamItemUpsertInputSchema = Schema.Struct({
  itemId: Schema.optional(Schema.String),
  sessionId: Schema.String,
  stageId: Schema.String,
  protocol: Schema.optional(AgentProtocolSchema),
  turnIndex: Schema.optional(Schema.Number),
  itemType: AgentStreamItemTypeSchema,
  status: Schema.optional(AgentStreamItemStatusSchema),
  title: Schema.optional(Schema.String),
  detailText: Schema.optional(Schema.String),
  appendDelta: Schema.optional(Schema.Boolean),
  payloadJson: Schema.optional(Schema.String),
  durationMs: Schema.optional(Schema.Number),
  usedTokens: Schema.optional(Schema.Number),
  maxTokens: Schema.optional(Schema.Number),
  cachedTokens: Schema.optional(Schema.Number),
  reasoningTokens: Schema.optional(Schema.Number),
});
export type AgentStreamItemUpsertInput = typeof AgentStreamItemUpsertInputSchema.Type;

export const SessionCompactInputSchema = Schema.Struct({
  sessionId: Schema.optional(Schema.String),
  stageId: Schema.optional(Schema.String),
  keepRecentTurns: Schema.optional(Schema.Number),
  summaryNote: Schema.optional(Schema.String),
});
export type SessionCompactInput = typeof SessionCompactInputSchema.Type;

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

export const AwaitWorkflowSignalInputSchema = Schema.Struct({
  signalName: Schema.String,
  /** The awaiting worker: only the worker holding the run's lease may await (awaiting consumes a signal). */
  workerId: Schema.String,
  /** The attempt number from claim, required of every worker call on a run. */
  attempt: Schema.Number,
  stageId: Schema.optional(Schema.String),
});

export const ScheduleOverlapPolicySchema = Schema.Literals([
  "skip",
  "allow",
  "buffer_one",
  "cancel_other",
]);

export const ScheduleCreateInputSchema = Schema.Struct({
  id: Schema.optional(Schema.String),
  name: Schema.String,
  factoryId: Schema.String,
  queueId: Schema.optional(Schema.String),
  armId: Schema.optional(Schema.String),
  cronExpr: Schema.String,
  timezone: Schema.optional(Schema.String),
  status: Schema.optional(Schema.Literals(["active", "paused"])),
  overlapPolicy: Schema.optional(ScheduleOverlapPolicySchema),
  batchSize: Schema.optional(Schema.Number),
  priority: Schema.optional(Schema.Literals(["high", "normal", "low"])),
  payloadJson: Schema.optional(Schema.String),
});

export const ScheduleUpdateInputSchema = Schema.Struct({
  name: Schema.optional(Schema.String),
  factoryId: Schema.optional(Schema.String),
  queueId: Schema.optional(Schema.String),
  armId: Schema.optional(Schema.String),
  cronExpr: Schema.optional(Schema.String),
  timezone: Schema.optional(Schema.String),
  status: Schema.optional(Schema.Literals(["active", "paused"])),
  overlapPolicy: Schema.optional(ScheduleOverlapPolicySchema),
  batchSize: Schema.optional(Schema.Number),
  priority: Schema.optional(Schema.Literals(["high", "normal", "low"])),
  payloadJson: Schema.optional(Schema.String),
});

export const BanditArmCreateInputSchema = Schema.Struct({
  factoryId: Schema.String,
  slug: Schema.String,
  role: Schema.optional(Schema.Literals(["baseline", "gepa", "mipro", "explore", "custom"])),
  status: Schema.optional(Schema.Literals(["active", "candidate"])),
  parentArmId: Schema.optional(Schema.String),
  optimizer: Schema.optional(Schema.String),
  configJson: Schema.String,
});
