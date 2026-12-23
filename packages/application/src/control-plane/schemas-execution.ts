import { type AttachmentRef, AttachmentRefSchema, FactoryRunRowSchema, PARENT_CLOSE_POLICIES, RunPrioritySchema } from "@domains/factory-runs/api";
import { AGENT_PROTOCOLS, LEGACY_ANTIGRAVITY_PROTOCOL } from "@factorify/provider-registry/catalog";
import { Schema } from "effect";

/** The protocols of the built-in providers. "acp" is still taken from callers older than agy-stream-json, and stored as that. */
export const AgentProtocolSchema = Schema.Literals([...AGENT_PROTOCOLS, LEGACY_ANTIGRAVITY_PROTOCOL]);

/**
 * Opt-in execution timeout in seconds, as Temporal's WorkflowExecutionTimeout: the run ends
 * timed_out once this long has passed since its creation (or latest resume), whatever it is doing.
 * Absent: the run may run and wait for as long as it takes.
 */
export const ExecutionTimeoutSecSchema = Schema.optional(Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0))));

export { AttachmentRefSchema, type AttachmentRef };

/** A run as it is sent. A control plane of an older version leaves out what is optional here. */
export const RunFields = {
  ...FactoryRunRowSchema.fields,
  required_capabilities: Schema.optionalKey(FactoryRunRowSchema.fields.required_capabilities),
  arm_reward: Schema.optionalKey(FactoryRunRowSchema.fields.arm_reward),
  history_pruned_at: Schema.optionalKey(FactoryRunRowSchema.fields.history_pruned_at),
};

export const QueueCreateInputSchema = Schema.Struct({
  id: Schema.String,
  kind: Schema.optional(Schema.Literals(["intake", "resource"])),
  maxConcurrency: Schema.optional(Schema.Number),
  spendCapMillicents: Schema.optional(Schema.NullOr(Schema.Number)),
});

export const ChildWorkflowSpawnInputSchema = Schema.Struct({
  parentStageId: Schema.String,
  factoryId: Schema.String,
  queueId: Schema.optional(Schema.String),
  armId: Schema.optional(Schema.String),
  priority: Schema.optional(RunPrioritySchema),
  runId: Schema.optional(Schema.String),
  title: Schema.String,
  payloadJson: Schema.String,
  /** What the child does when this parent closes first; config [runs] parent_close_policy when absent. */
  parentClosePolicy: Schema.optional(Schema.Literals(PARENT_CLOSE_POLICIES)),
  executionTimeoutSec: ExecutionTimeoutSecSchema,
});
export type ChildWorkflowSpawnInput = typeof ChildWorkflowSpawnInputSchema.Type;

/** The worker and attempt that write to a run's conversations: refused once another holds the run. Absent from an older worker. */
export const TranscriptWriterFields = { workerId: Schema.optional(Schema.String), attempt: Schema.optional(Schema.Number) };

export const AgentMessageCreateInputSchema = Schema.Struct({
  ...TranscriptWriterFields,
  /** The sender's own id for the message: sent again with it, the message is stored once. */
  messageId: Schema.optional(Schema.String),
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
  /** The step to go back to. Without one the run carries on where it failed. */
  fromStage: Schema.optional(Schema.String),
  invalidateDownstream: Schema.optional(Schema.Boolean),
  note: Schema.optional(Schema.String),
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

const AgentStreamItemTypeSchema = Schema.Literals([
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
  "token_usage",
]);

const AgentStreamItemStatusSchema = Schema.Literals([
  "inProgress",
  "completed",
  "failed",
  "declined",
]);

export const AgentStreamItemUpsertInputSchema = Schema.Struct({
  ...TranscriptWriterFields,
  itemId: Schema.optional(Schema.String),
  sessionId: Schema.String,
  stageId: Schema.String,
  protocol: Schema.optional(AgentProtocolSchema),
  turnIndex: Schema.optional(Schema.Finite),
  itemType: AgentStreamItemTypeSchema,
  status: Schema.optional(AgentStreamItemStatusSchema),
  title: Schema.optional(Schema.String),
  detailText: Schema.optional(Schema.String),
  appendDelta: Schema.optional(Schema.Boolean),
  payloadJson: Schema.optional(Schema.String),
  durationMs: Schema.optional(Schema.Finite),
  usedTokens: Schema.optional(Schema.Finite),
  maxTokens: Schema.optional(Schema.Finite),
  cachedTokens: Schema.optional(Schema.Finite),
  reasoningTokens: Schema.optional(Schema.Finite),
});
export type AgentStreamItemUpsertInput = typeof AgentStreamItemUpsertInputSchema.Type;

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

export const NewArmRoleSchema = Schema.Literals(["explore", "baseline", "gepa", "mipro", "custom"]);
export const NewArmStatusSchema = Schema.Literals(["active", "candidate"]);

export const BanditArmCreateInputSchema = Schema.Struct({
  factoryId: Schema.String,
  slug: Schema.String,
  role: Schema.optional(NewArmRoleSchema),
  status: Schema.optional(NewArmStatusSchema),
  /** The arm it was made from. */
  parentArmId: Schema.optional(Schema.String),
  optimizer: Schema.optional(Schema.String),
  configJson: Schema.String,
});
