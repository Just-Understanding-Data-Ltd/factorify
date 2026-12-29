/** The runs that wait to be claimed, in the order in which they are. */
import { type SQL, sql } from "drizzle-orm";
import { Schema } from "effect";
import { type ControlPlaneSqlite, DAY_MS } from "@factorify/runtime";

const QueuedRunRow = Schema.Struct({
  id: Schema.String,
  root_run_id: Schema.NullOr(Schema.String),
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
const farFrom = (at: string): string => new Date(Date.parse(at) + DAY_MS).toISOString();

/** Whether a run with this `not_before` still waits for its retry at `at`, by the rule that a claim follows. */
export const waitsForRetry = (notBefore: string, at: string): boolean => notBefore > at && notBefore <= farFrom(at);

/** A factory that is stopped. Its queued runs stay where they are, but for one and those that it started. */
interface StoppedFactory {
  readonly factoryId: string;
  readonly butFor: string | null;
}

const heldBy = ({ factoryId, butFor }: StoppedFactory): SQL =>
  butFor === null ? sql`r.factory_id = ${factoryId}` : sql`(r.factory_id = ${factoryId} AND r.id <> ${butFor} AND COALESCE(r.root_run_id, '') <> ${butFor})`;

const notHeldBy = (stopped: ReadonlyArray<StoppedFactory>): SQL => (stopped.length === 0 ? sql`` : sql` AND NOT (${sql.join(stopped.map(heldBy), sql` OR `)})`);

/** But the runs of these workspaces, which their budget holds. A run of no workspace is never held by one. */
const notOf = (workspaces: ReadonlyArray<string>): SQL => (workspaces.length === 0 ? sql`` : sql` AND (r.workspace_id IS NULL OR r.workspace_id NOT IN ${workspaces})`);

/**
 * The runs that may be claimed at `at` on the queues that are active, by priority and then by age, but those that the
 * stop of their factory holds. A run without a workflow is never claimed. Each row is decoded when it is reached, as a
 * claim mostly takes one of the first. With `workflows`, each `name@version`, they are only the runs of those: thousands
 * may wait for a worker that is not there. The runs of `heldWorkspaces` stay where they are too.
 *
 * SQL text, because the runs belong to factory-runs and the order of runs of the same moment is the one
 * SQLite finds them in, which another statement could change.
 */
export function* queuedRuns(
  db: ControlPlaneSqlite,
  at: string,
  stopped: ReadonlyArray<StoppedFactory> = [],
  workflows?: ReadonlyArray<string>,
  heldWorkspaces: ReadonlyArray<string> = [],
): Generator<typeof QueuedRunRow.Type> {
  const rows = db.all(sql`SELECT r.id, r.root_run_id, r.queue_id, r.current_stage, r.attempts,
      json_extract(r.manifest_json, '$.workflow.name') AS workflow_name,
      json_extract(r.manifest_json, '$.workflow.version') AS workflow_version,
      r.required_capabilities
    FROM factory_runs r
    JOIN queues q ON q.id = r.queue_id
    WHERE r.status = 'queued' AND q.status = 'active' AND (r.not_before IS NULL OR r.not_before <= ${at} OR r.not_before > ${farFrom(at)})
      AND workflow_name IS NOT NULL AND workflow_version IS NOT NULL${notHeldBy(stopped)}${notOf(heldWorkspaces)}${workflows ? sql` AND workflow_name || '@' || workflow_version IN ${workflows}` : sql``}
    ORDER BY
      CASE r.priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END,
      r.created_at ASC`);
  for (const row of rows) yield decodeRow(row);
}
