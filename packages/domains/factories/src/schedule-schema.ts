/** What a schedule is to whoever reads one, and how a firing of it ends: effect only, so that clients can use it. */
import { Schema } from "effect";

export const CronPresetSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  cronExpr: Schema.String,
  description: Schema.String,
});
export type CronPreset = typeof CronPresetSchema.Type;

/** A schedule as it is kept, with the next times it is due: none while it is paused. */
export const WorkflowScheduleViewSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  factory_id: Schema.String,
  queue_id: Schema.String,
  arm_id: Schema.String,
  cron_expr: Schema.String,
  timezone: Schema.String,
  status: Schema.Literals(["active", "paused"]),
  overlap_policy: Schema.Literals(["skip", "allow", "buffer_one", "cancel_other"]),
  batch_size: Schema.Finite,
  priority: Schema.Literals(["high", "normal", "low"]),
  payload_json: Schema.String,
  next_run_at: Schema.String,
  last_run_at: Schema.NullOr(Schema.String),
  last_run_id: Schema.NullOr(Schema.String),
  total_runs: Schema.Finite,
  skipped_runs: Schema.Finite,
  buffered_pending: Schema.Finite,
  last_error: Schema.NullOr(Schema.String),
  created_at: Schema.String,
  updated_at: Schema.String,
  upcomingRuns: Schema.Array(Schema.String),
});
export type WorkflowScheduleView = typeof WorkflowScheduleViewSchema.Type;

export const ScheduleFiringSchema = Schema.Struct({
  scheduleId: Schema.String,
  scheduleName: Schema.String,
  factoryId: Schema.String,
  queueId: Schema.String,
  /** `missed`: a tick found every due slot older than the catch-up window and skipped them. */
  outcome: Schema.Literals(["triggered", "skipped", "missed", "buffered", "duplicate"]),
  createdRunIds: Schema.Array(Schema.String),
  nextRunAt: Schema.String,
});
