/** The runs that wait to be claimed, in the order in which they are. */
import { type SQL, sql } from "drizzle-orm";
import { Schema } from "effect";
import type { ControlPlaneSqlite } from "@factorify/runtime";

const QueuedRunRow = Schema.Struct({
  id: Schema.String,
  queue_id: Schema.String,
  current_stage: Schema.String,
  attempts: Schema.Number,
  workflow_name: Schema.String,
  workflow_version: Schema.Number,
  /** JSON list of the capabilities its next step needs; null when it asks for none. */
  required_capabilities: Schema.NullOr(Schema.String),
});
const decodeRow = Schema.decodeUnknownSync(QueuedRunRow);

/**
 * No retry waits for longer than a day (`max_interval_sec` in config.toml), so one that is due later than
 * this was dated by a clock that was ahead. It counts as due.
 */
const farFrom = (at: string): string => new Date(Date.parse(at) + 86_400_000).toISOString();

/** Whether a run with this `not_before` still waits for its retry at `at`, by the rule that a claim follows. */
export const waitsForRetry = (notBefore: string, at: string): boolean => notBefore > at && notBefore <= farFrom(at);

const notOf = (factoryIds: ReadonlyArray<string>): SQL =>
  factoryIds.length === 0 ? sql`` : sql` AND r.factory_id NOT IN (${sql.join(factoryIds.map((id) => sql`${id}`), sql`, `)})`;

/**
 * The runs that may be claimed at `at` on the queues that are active, by priority and then by age, but those of the
 * factories that are `stopped`. A run without a workflow is never claimed. Each row is decoded when it is reached, as a
 * claim mostly takes one of the first.
 *
 * SQL text, because the runs belong to factory-runs and the order of runs of the same moment is the one
 * SQLite finds them in, which another statement could change.
 */
export function* queuedRuns(db: ControlPlaneSqlite, at: string, stopped: ReadonlyArray<string> = []): Generator<typeof QueuedRunRow.Type> {
  const rows = db.all(sql`SELECT r.id, r.queue_id, r.current_stage, r.attempts,
      json_extract(r.manifest_json, '$.workflow.name') AS workflow_name,
      json_extract(r.manifest_json, '$.workflow.version') AS workflow_version,
      r.required_capabilities
    FROM factory_runs r
    JOIN queues q ON q.id = r.queue_id
    WHERE r.status = 'queued' AND q.status = 'active' AND (r.not_before IS NULL OR r.not_before <= ${at} OR r.not_before > ${farFrom(at)})
      AND workflow_name IS NOT NULL AND workflow_version IS NOT NULL${notOf(stopped)}
    ORDER BY
      CASE r.priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END,
      r.created_at ASC`);
  for (const row of rows) yield decodeRow(row);
}
