/**
 * The rows of the tables these repositories read whole. SQLite checks no types when it answers, so a row
 * is decoded with its schema; rows.test.ts holds each one to the table's columns, because decoding
 * drops a column the schema does not name.
 */
import { Schema } from "effect";

export const RunRow = Schema.Struct({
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
  timeline_ast_json: Schema.NullOr(Schema.String),
  leased_by_worker: Schema.NullOr(Schema.String),
  lease_expires_at: Schema.NullOr(Schema.String),
  rubric_score: Schema.NullOr(Schema.Number),
  blocker_count: Schema.NullOr(Schema.Number),
  human_verdict: Schema.NullOr(Schema.String),
  final_artifact_uri: Schema.NullOr(Schema.String),
  final_artifact_sha256: Schema.NullOr(Schema.String),
  cost_millicents: Schema.Number,
  attempts: Schema.Number,
  last_error: Schema.NullOr(Schema.String),
  created_at: Schema.String,
  updated_at: Schema.String,
  published_at: Schema.NullOr(Schema.String),
  parent_run_id: Schema.NullOr(Schema.String),
  parent_stage_id: Schema.NullOr(Schema.String),
  root_run_id: Schema.NullOr(Schema.String),
  depth: Schema.Number,
  /** A queued run is not claimed before this; null when it may be at once. */
  not_before: Schema.NullOr(Schema.String),
  parent_close_policy: Schema.NullOr(Schema.String),
  execution_timeout_sec: Schema.NullOr(Schema.Number),
  /** JSON list of the capabilities a typed workflow's next step needs; null when it asks for none. */
  required_capabilities: Schema.NullOr(Schema.String),
  /** What the run counts for its arm, from 0 to 1; null while it is no trial of it. */
  arm_reward: Schema.NullOr(Schema.Number),
});
export type RunRow = typeof RunRow.Type;

export const QueueRow = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  status: Schema.String,
  priority_policy: Schema.String,
  min_concurrency: Schema.Number,
  max_concurrency: Schema.Number,
  cwnd: Schema.Number,
  ssthresh: Schema.Number,
  rtt_ewma_ms: Schema.NullOr(Schema.Number),
  consecutive_failures: Schema.Number,
  last_failure_sig: Schema.NullOr(Schema.String),
  updated_at: Schema.String,
  spend_cap_millicents: Schema.NullOr(Schema.Number),
  healthy_streak: Schema.Number,
  cooldown_until: Schema.NullOr(Schema.String),
  last_signal: Schema.NullOr(Schema.String),
});
export type QueueRow = typeof QueueRow.Type;

export const FactoryRow = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  version: Schema.String,
  output_type: Schema.String,
  default_rubric_id: Schema.String,
  approval_mode: Schema.String,
  auto_approve_min_score: Schema.NullOr(Schema.Number),
  plugin_id: Schema.String,
  updated_at: Schema.String,
  payload_schema_json: Schema.String,
  /** The typed workflow its runs carry out; both null for a factory whose vertical has yet to be loaded with one. */
  workflow_name: Schema.NullOr(Schema.String),
  workflow_version: Schema.NullOr(Schema.Number),
  /** The workflow's named agents, as JSON. */
  agents_json: Schema.String,
  reward_json: Schema.NullOr(Schema.String),
  improve_json: Schema.NullOr(Schema.String),
});
export type FactoryRow = typeof FactoryRow.Type;

export const RubricRow = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  version: Schema.String,
  pass_threshold: Schema.Number,
  criteria_json: Schema.String,
  updated_at: Schema.String,
});
export type RubricRow = typeof RubricRow.Type;

export const AnnotationRow = Schema.Struct({
  id: Schema.String,
  run_id: Schema.String,
  factory_id: Schema.String,
  verdict: Schema.String,
  reviewer: Schema.String,
  note: Schema.NullOr(Schema.String),
  tags_json: Schema.String,
  criterion_overrides_json: Schema.String,
  ai_passed: Schema.NullOr(Schema.Number),
  created_at: Schema.String,
});
export type AnnotationRow = typeof AnnotationRow.Type;

export const BanditArmRow = Schema.Struct({
  id: Schema.String,
  factory_id: Schema.String,
  slug: Schema.String,
  status: Schema.String,
  parent_arm_id: Schema.NullOr(Schema.String),
  optimizer: Schema.NullOr(Schema.String),
  config_json: Schema.String,
  trials: Schema.Number,
  successes: Schema.Number,
  reward_sum: Schema.Number,
  total_cost_millicents: Schema.Number,
  updated_at: Schema.String,
  /** Where a proposed arm came from; null for every other arm. */
  proposal_json: Schema.NullOr(Schema.String),
});
export type BanditArmRow = typeof BanditArmRow.Type;

export const AuditLogRow = Schema.Struct({
  id: Schema.String,
  actor: Schema.String,
  action: Schema.String,
  resource_type: Schema.String,
  resource_id: Schema.String,
  detail_json: Schema.String,
  created_at: Schema.String,
});
export type AuditLogRow = typeof AuditLogRow.Type;
