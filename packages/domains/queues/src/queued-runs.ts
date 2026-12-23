/** The runs that wait to be claimed, in the order in which they are. */
import { sql } from "drizzle-orm";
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
 * The runs that may be claimed at `at` on the queues that are active, by priority and then by age. A run
 * without a workflow is never claimed. Each row is decoded when it is reached, as a claim mostly takes one of the first.
 *
 * SQL text, because the runs belong to factory-runs and the order of runs of the same moment is the one
 * SQLite finds them in, which another statement could change.
 */
export function* queuedRuns(db: ControlPlaneSqlite, at: string): Generator<typeof QueuedRunRow.Type> {
  const rows = db.all(sql`SELECT r.id, r.queue_id, r.current_stage, r.attempts,
      json_extract(r.manifest_json, '$.workflow.name') AS workflow_name,
      json_extract(r.manifest_json, '$.workflow.version') AS workflow_version,
      r.required_capabilities
    FROM factory_runs r
    JOIN queues q ON q.id = r.queue_id
    WHERE r.status = 'queued' AND q.status = 'active' AND (r.not_before IS NULL OR r.not_before <= ${at})
      AND workflow_name IS NOT NULL AND workflow_version IS NOT NULL
    ORDER BY
      CASE r.priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END,
      r.created_at ASC`);
  for (const row of rows) yield decodeRow(row);
}
