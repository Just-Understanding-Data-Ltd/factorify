/**
 * An agent's session and what was said and done in it, as the control plane serves them: the columns of this domain's
 * tables. Effect only, so a client can read the answers with it. transcript-row-schemas.test.ts holds each one to its table.
 * The identifier is its name in the API reference.
 */
import { Schema } from "effect";

const NullableText = Schema.NullOr(Schema.String);
const NullableNumber = Schema.NullOr(Schema.Finite);

export const AgentSessionSchema = Schema.Struct({
  session_id: Schema.String,
  run_id: NullableText,
  stage_id: NullableText,
  protocol: Schema.String,
  provider_id: Schema.String,
  /** The harness's own id for the session; empty until the worker reports it. */
  native_session_id: Schema.String,
  workspace_path: NullableText,
  /** The session this one was forked from, and the last turn it kept. */
  parent_session_id: NullableText,
  forked_from_turn: NullableNumber,
  status: Schema.String,
  created_at: Schema.String,
  updated_at: Schema.String,
}).annotate({ identifier: "AgentSession" });

/** One turn of a session's transcript, numbered per session from 0. */
export const AgentMessageSchema = Schema.Struct({
  id: Schema.String,
  session_id: Schema.String,
  run_id: Schema.String,
  stage_id: Schema.String,
  turn_index: Schema.Finite,
  role: Schema.String,
  mode: Schema.String,
  content_text: Schema.String,
  /** JSON array of the artifacts attached to the turn. */
  attachments_json: Schema.String,
  metadata_json: Schema.String,
  created_at: Schema.String,
}).annotate({ identifier: "AgentMessage" });

/** Something an agent streamed during a session: reasoning, a tool call, a text delta, usage. */
export const AgentStreamItemSchema = Schema.Struct({
  id: Schema.String,
  run_id: Schema.String,
  session_id: Schema.String,
  stage_id: Schema.String,
  protocol: Schema.String,
  turn_index: Schema.Finite,
  item_type: Schema.String,
  status: Schema.String,
  title: Schema.String,
  detail_text: Schema.String,
  payload_json: Schema.String,
  duration_ms: NullableNumber,
  used_tokens: NullableNumber,
  max_tokens: NullableNumber,
  cached_tokens: NullableNumber,
  reasoning_tokens: NullableNumber,
  created_at: Schema.String,
  updated_at: Schema.String,
}).annotate({ identifier: "AgentStreamItem" });
