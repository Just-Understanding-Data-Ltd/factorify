/**
 * What a run is and what hangs on it, as the control plane serves it: the columns of this domain's tables. Effect only,
 * so a client can read the answers with it. run-row-schemas.test.ts holds each one to its table, because a column that
 * is not named here does not leave the control plane. A column takes any text unless the database only ever held a
 * fixed list, so that no old row makes a page fail. The identifier is its name in the API reference.
 */
import { Schema } from "effect";

const NullableText = Schema.NullOr(Schema.String);
const NullableNumber = Schema.NullOr(Schema.Finite);

export const FactoryRunRowSchema = Schema.Struct({
  id: Schema.String,
  factory_id: Schema.String,
  queue_id: Schema.String,
  arm_id: Schema.String,
  title: Schema.String,
  status: Schema.String,
  current_stage: Schema.String,
  priority: Schema.String,
  input_sha256: Schema.String,
  manifest_json: Schema.String,
  timeline_ast_json: NullableText,
  leased_by_worker: NullableText,
  lease_expires_at: NullableText,
  rubric_score: NullableNumber,
  blocker_count: NullableNumber,
  human_verdict: NullableText,
  final_artifact_uri: NullableText,
  final_artifact_sha256: NullableText,
  cost_millicents: Schema.Finite,
  attempts: Schema.Finite,
  last_error: NullableText,
  created_at: Schema.String,
  updated_at: Schema.String,
  published_at: NullableText,
  parent_run_id: NullableText,
  parent_stage_id: NullableText,
  root_run_id: NullableText,
  depth: Schema.Finite,
  /** A queued run is not claimed before this; null when it may be at once. */
  not_before: NullableText,
  parent_close_policy: NullableText,
  execution_timeout_sec: NullableNumber,
  /** JSON list of the capabilities a typed workflow's next step needs; null when it asks for none. */
  required_capabilities: NullableText,
  /** What the run counts for its arm, from 0 to 1; null while it is no trial of it. */
  arm_reward: NullableNumber,
}).annotate({ identifier: "FactoryRunRow" });

export const FactoryEventRowSchema = Schema.Struct({
  event_id: Schema.String,
  schema_version: Schema.String,
  event_type: Schema.String,
  occurred_at: Schema.String,
  source: Schema.String,
  actor: Schema.String,
  trace_id: NullableText,
  run_id: NullableText,
  factory_id: NullableText,
  queue_id: NullableText,
  stage_id: NullableText,
  worker_id: NullableText,
  session_id: NullableText,
  payload_json: Schema.String,
}).annotate({ identifier: "FactoryEventRow" });
