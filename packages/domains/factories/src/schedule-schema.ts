/** What a schedule is to whoever reads one, and how a firing of it ends: effect only, so that clients can use it. */
import { Schema } from "effect";

export const CronPresetSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  cronExpr: Schema.String,
  description: Schema.String,
});
export type CronPreset = typeof CronPresetSchema.Type;

/** A run that a schedule started, and how far it has got. */
const ScheduledRunSchema = Schema.Struct({
  id: Schema.String,
  status: Schema.String,
  created_at: Schema.String,
  updated_at: Schema.String,
});
export type ScheduledRun = typeof ScheduledRunSchema.Type;

/**
 * Why a schedule starts nothing, or has left a time out: its times cannot be read (`timing`), its factory
 * cannot run (`factory`) or cannot read what the schedule starts its runs with (`values`), it leaves times out
 * while a run of it is open (`skipping`), one waits for that run (`waiting`), or Factorify was not running when
 * it was last due (`missed`).
 */
const ScheduleObstacleSchema = Schema.Struct({
  kind: Schema.Literals(["timing", "factory", "values", "skipping", "waiting", "missed"]),
  message: Schema.String,
});
export type ScheduleObstacle = typeof ScheduleObstacleSchema.Type;

/** A schedule as it is kept, with the next times it is due, none while it is paused, and how it has gone. */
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
  /** Why nothing was started when it was last due. Null once something was, and when it is resumed or gets other times. */
  last_error: Schema.NullOr(Schema.String),
  created_at: Schema.String,
  updated_at: Schema.String,
  upcomingRuns: Schema.Array(Schema.String),
  // The rest is absent from an older control plane.
  /** The runs that it started the last time, in their order. */
  lastRuns: Schema.optionalKey(Schema.Array(ScheduledRunSchema)),
  /** Those of its runs that have not ended. */
  openRuns: Schema.optionalKey(Schema.Struct({ count: Schema.Finite, oldest: Schema.NullOr(ScheduledRunSchema) })),
  obstacle: Schema.optionalKey(Schema.NullOr(ScheduleObstacleSchema)),
  /** The workspace that its runs belong to; null when they belong to none. */
  workspace_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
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
