/** The rows of a run, a factory, a queue and a worker, as the control plane's lists answer them. */
import type { AnswerOf, controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import type { FactoryPayloadField } from "@factorify/application/control-plane/schemas";
import { Schema } from "effect";
import { NullableNumber, NullableString } from "./field-schemas";

export type { FactoryPayloadField };

export type QueueRow = AnswerOf<typeof cp.queues.listQueues>["queues"][number];

export type WorkerRow = AnswerOf<typeof cp.workers.listWorkers>["workers"][number];

export type FactoryRow = AnswerOf<typeof cp.factories.listFactories>["factories"][number];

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
