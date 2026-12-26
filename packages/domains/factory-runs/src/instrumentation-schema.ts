/** The instrumentation event envelope every Factorify surface emits: effect only, so clients can validate events too. */
import { Schema } from "effect";

export const INSTRUMENTATION_SCHEMA_VERSION = "1.0.0" as const;

export const FactoryEventTypeSchema = Schema.Literals([
  "run_created",
  "run_claimed",
  "run_stage_started",
  "run_stage_completed",
  "run_passed",
  "run_failed",
  "run_rejected",
  "run_dead_lettered",
  "run_transitioned",
  "run_reset",
  "run_cancel_requested",
  "signals_unused",
  "run_cancelled",
  "run_terminated",
  "run_timed_out",
  "run_enriched",
  "approval_requested",
  "approval_resolved",
  "annotation_recorded",
  "review_settings_updated",
  "approval_rule_updated",
  "factory_stopped",
  "factory_started",
  "supervisor_updated",
  "supervisor_asked",
  "supervisor_change_loaded",
  // Written before review settings had this name.
  "annotation_view_updated",
  "metric_recorded",
  "external_ref_recorded",
  "worker_booted",
  "worker_registered",
  // Written at every renewal, before only a lost lease was an event.
  "worker_lease_renewed",
  "worker_lease_lost",
  "worker_drained",
  "worker_resumed",
  "worker_deregistered",
  "worker_reclaimed",
  "queue_batch_pushed",
  "queue_paused",
  "queue_resumed",
  "queue_draining",
  "queue_limit_changed",
  "andon_triggered",
  "session_upserted",
  "gepa_candidate_created",
  "gepa_candidate_refused",
  "gepa_proposal_skipped",
  "bandit_arm_selected",
  "bandit_arm_created",
  "bandit_drift_decayed",
  "bandit_arm_status_changed",
  "backup_completed",
  "queue_created",
  "child_workflow_started",
  "child_workflow_completed",
  "child_workflow_failed",
  "attachment_uploaded",
  "agent_message_recorded",
  "session_forked",
  // Written before compacting was removed.
  "session_compacted",
  "workflow_signal_sent",
  "workflow_signal_refused",
  "schedule_created",
  "schedule_updated",
  "schedule_triggered",
  "schedule_skipped",
  "schedule_missed",
  "schedule_deleted",
  // Written for every piece of an agent's answer, before they were left out of the log.
  "agent_stream_item",
  "run_history_pruned",
  "local_files_moved",
  "run_attempt_closed",
  "replay_diverged",
  // A step was stopped before it ended.
  "run_stage_stopped",
  "disk_cleanup_ended",
  "worktree_cleanup_ended",
]);
export type FactoryEventType = typeof FactoryEventTypeSchema.Type;

const FactoryEventSourceSchema = Schema.Literals([
  "control-plane",
  // Any worker. Stored with every event and sent by older workers, so the name stays.
  "studio-worker",
  "cli",
]);
export type FactoryEventSource = typeof FactoryEventSourceSchema.Type;

const FactoryEventPayloadValueSchema = Schema.Union([
  Schema.String,
  Schema.Number,
  Schema.Boolean,
  Schema.Null,
]);
export type FactoryEventPayloadValue = typeof FactoryEventPayloadValueSchema.Type;

export const FactoryEventEnvelopeSchema = Schema.Struct({
  eventId: Schema.String,
  schemaVersion: Schema.Literal(INSTRUMENTATION_SCHEMA_VERSION),
  eventType: FactoryEventTypeSchema,
  occurredAt: Schema.String,
  source: FactoryEventSourceSchema,
  actor: Schema.String,
  traceId: Schema.optional(Schema.String),
  runId: Schema.optional(Schema.String),
  factoryId: Schema.optional(Schema.String),
  queueId: Schema.optional(Schema.String),
  stageId: Schema.optional(Schema.String),
  workerId: Schema.optional(Schema.String),
  sessionId: Schema.optional(Schema.String),
  payload: Schema.Record(Schema.String, FactoryEventPayloadValueSchema),
});
export type FactoryEventEnvelope = typeof FactoryEventEnvelopeSchema.Type;
