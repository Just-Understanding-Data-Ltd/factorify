/** What a worker or an operator writes to a run's conversations: a session, a message, an item an agent streams. */
import { Schema } from "effect";
import { AGENT_PROTOCOLS, LEGACY_ANTIGRAVITY_PROTOCOL } from "@factorify/provider-registry/catalog";

/** The protocols of the built-in providers. "acp" is still taken from callers older than agy-stream-json, and stored as that. */
export const AgentProtocolSchema = Schema.Literals([...AGENT_PROTOCOLS, LEGACY_ANTIGRAVITY_PROTOCOL]);

/** The worker and attempt that write to a run's conversations: refused once another holds the run. Absent from an older worker. */
const TranscriptWriterSchema = Schema.Struct({ workerId: Schema.optional(Schema.String), attempt: Schema.optional(Schema.Finite) });
export type TranscriptWriter = typeof TranscriptWriterSchema.Type;

export const SessionUpsertInputSchema = Schema.Struct({
  ...TranscriptWriterSchema.fields,
  sessionId: Schema.String,
  runId: Schema.optional(Schema.String),
  stageId: Schema.optional(Schema.String),
  protocol: AgentProtocolSchema,
  providerId: Schema.String,
  nativeSessionId: Schema.String,
  workspacePath: Schema.optional(Schema.String),
  parentSessionId: Schema.optional(Schema.String),
  forkedFromTurn: Schema.optional(Schema.Finite),
  status: Schema.optional(Schema.Literals(["active", "paused", "completed", "failed"])),
});
export type SessionUpsertInput = typeof SessionUpsertInputSchema.Type;

export const AgentMessageCreateInputSchema = Schema.Struct({
  ...TranscriptWriterSchema.fields,
  /** The sender's own id for the message: sent again with it, the message is stored once. */
  messageId: Schema.optional(Schema.String),
  sessionId: Schema.String,
  stageId: Schema.String,
  role: Schema.Literals(["user", "assistant", "system", "tool"]),
  mode: Schema.optional(Schema.Literals(["normal", "resume", "fork"])),
  contentText: Schema.String,
  /** Artifacts of the run to attach: images and clips, at most MAX_RUN_ATTACHMENTS. */
  attachmentIds: Schema.optional(Schema.Array(Schema.String)),
  metadataJson: Schema.optional(Schema.String),
});
export type AgentMessageCreateInput = typeof AgentMessageCreateInputSchema.Type;

/** A stream item to create, or to update when the run already has one with `itemId`. */
export const AgentStreamItemUpsertInputSchema = Schema.Struct({
  ...TranscriptWriterSchema.fields,
  itemId: Schema.optional(Schema.String),
  sessionId: Schema.String,
  stageId: Schema.String,
  protocol: Schema.optional(AgentProtocolSchema),
  turnIndex: Schema.optional(Schema.Finite),
  itemType: Schema.Literals([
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
  ]),
  status: Schema.optional(Schema.Literals(["inProgress", "completed", "failed", "declined"])),
  title: Schema.optional(Schema.String),
  detailText: Schema.optional(Schema.String),
  /** Append `detailText` to the stored text instead of replacing it. */
  appendDelta: Schema.optional(Schema.Boolean),
  payloadJson: Schema.optional(Schema.String),
  durationMs: Schema.optional(Schema.Finite),
  usedTokens: Schema.optional(Schema.Finite),
  maxTokens: Schema.optional(Schema.Finite),
  cachedTokens: Schema.optional(Schema.Finite),
  reasoningTokens: Schema.optional(Schema.Finite),
});
export type AgentStreamItemUpsertInput = typeof AgentStreamItemUpsertInputSchema.Type;
