/** The rows of a run, a factory, a queue and a worker, as the control plane's lists answer them. */
import { FactoryPayloadFieldSchema, type FactoryPayloadField, WorkerHeartbeatInputSchema } from "@factorify/application/control-plane/schemas";
import { AgentSchema } from "@factorify/sdk/settings";
import { Schema } from "effect";
import { NullableNumber, NullableString } from "./field-schemas";

export type { FactoryPayloadField };

export const QueueRowSchema = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  status: Schema.String,
  min_concurrency: Schema.Number,
  max_concurrency: Schema.Number,
  cwnd: Schema.Number,
  ssthresh: Schema.Number,
  consecutive_failures: Schema.Number,
  last_failure_sig: NullableString,
  spend_cap_millicents: NullableNumber,
  updated_at: Schema.String,
  payloadFields: Schema.optionalKey(Schema.Array(FactoryPayloadFieldSchema)),
  running: Schema.Number,
  /** How many may run at once now: `max_concurrency`, or less while the limit adapts or the same failure keeps coming back. */
  limit: Schema.Number,
  adapting: Schema.Boolean,
  last_signal: NullableString,
});
export type QueueRow = typeof QueueRowSchema.Type;

/** A worker is listed with the load of its last heartbeat, as it sent it. */
const WorkerLoadSchema = WorkerHeartbeatInputSchema.fields.load.schema.members[0];
export type WorkerLoad = typeof WorkerLoadSchema.Type;

export const WorkerRowSchema = Schema.Struct({
  worker_id: Schema.String,
  host_slug: Schema.String,
  name: Schema.String,
  status: Schema.String,
  capabilities_json: Schema.String,
  max_concurrency: Schema.Number,
  in_flight: Schema.Number,
  cwnd: Schema.Number,
  ram_free_gb: NullableNumber,
  swap_used_mb: NullableNumber,
  disk_free_gb: NullableNumber,
  version: NullableString,
  registered_at: Schema.String,
  last_heartbeat_at: Schema.String,
  /** The typed workflows it runs, as `name@version`, in a JSON list. */
  workflows_json: Schema.String,
  /** Null for an older worker, and for one that has just started. */
  load: Schema.NullOr(WorkerLoadSchema),
});
export type WorkerRow = typeof WorkerRowSchema.Type;

export const FactoryRowSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  version: Schema.String,
  output_type: Schema.String,
  /** The workflow that carries out its runs; both null for a factory saved without one. */
  workflow_name: Schema.optionalKey(NullableString),
  workflow_version: Schema.optionalKey(NullableNumber),
  /** The workflow's named agents. Absent from an older control plane. */
  agents: Schema.optionalKey(Schema.Array(AgentSchema)),
  payloadFields: Schema.optionalKey(Schema.Array(FactoryPayloadFieldSchema)),
});
export type FactoryRow = typeof FactoryRowSchema.Type;

export const RunRowSchema = Schema.Struct({
  id: Schema.String,
  factory_id: Schema.String,
  queue_id: Schema.String,
  arm_id: Schema.String,
  title: Schema.String,
  status: Schema.String,
  current_stage: Schema.String,
  priority: Schema.String,
  manifest_json: Schema.String,
  timeline_ast_json: NullableString,
  leased_by_worker: NullableString,
  rubric_score: NullableNumber,
  /** The pass mark of the run's factory; only a single run's detail carries it. */
  pass_threshold: Schema.optionalKey(Schema.Number),
  blocker_count: NullableNumber,
  /** What the run earned its arm, from 0 to 1; null while it is no trial of it. Absent from an older control plane. */
  arm_reward: Schema.optionalKey(NullableNumber),
  /** When what the run had finished was deleted, after which it cannot be resumed. Absent from an older control plane. */
  history_pruned_at: Schema.optionalKey(NullableString),
  human_verdict: NullableString,
  final_artifact_uri: NullableString,
  final_artifact_sha256: NullableString,
  cost_millicents: Schema.Number,
  attempts: Schema.Number,
  last_error: NullableString,
  created_at: Schema.String,
  updated_at: Schema.String,
  parent_run_id: NullableString,
  parent_stage_id: NullableString,
  root_run_id: NullableString,
  depth: Schema.Number,
  child_count: Schema.optionalKey(Schema.Number),
  /** What the next step needs of a worker, as a JSON list; null when any worker of its workflow will do. */
  required_capabilities: Schema.optionalKey(NullableString),
});
export type RunRow = typeof RunRowSchema.Type;
