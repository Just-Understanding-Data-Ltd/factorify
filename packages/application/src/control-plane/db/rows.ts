/**
 * The rows of the tables these repositories read whole. SQLite checks no types when it answers, so a row
 * is decoded with its schema; rows.test.ts holds each one to the columns that are read, because decoding
 * drops a column the schema does not name.
 */
import { FactoryRunRowSchema } from "@domains/factory-runs/api";
import { Schema } from "effect";

export const RunRow = FactoryRunRowSchema;
export type RunRow = typeof RunRow.Type;

export const QueueRow = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  status: Schema.String,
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
  shrunk_at: Schema.NullOr(Schema.String),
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
