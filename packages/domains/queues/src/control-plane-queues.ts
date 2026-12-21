/**
 * Control-plane queue rows. Claim only takes runs whose queue row exists, so whatever enqueues a
 * run first makes sure its intake queue does. Takes the caller's Drizzle handle to join its
 * transaction. The control-plane queues table has no Drizzle definition yet: its name collides
 * with the edge queues scaffold in ./schema.ts (docs/design/control-plane-on-drizzle.md, step 3).
 */
import { sql } from "drizzle-orm";
import { Schema } from "effect";
import type { ControlPlaneSqlite } from "@tx-agent-kit/runtime";

export interface IntakeQueueDefaults {
  readonly id: string;
  readonly maxConcurrency: number;
  readonly cwnd: number;
  readonly ssthresh: number;
  readonly updatedAt: string;
}

/** Create an active intake queue with these AIMD bounds, unless the queue already exists. */
export const ensureIntakeQueue = (db: ControlPlaneSqlite, queue: IntakeQueueDefaults): void => {
  db.run(sql`INSERT OR IGNORE INTO queues
    (id, kind, status, min_concurrency, max_concurrency, cwnd, ssthresh, consecutive_failures, updated_at)
    VALUES (${queue.id}, 'intake', 'active', 1, ${queue.maxConcurrency}, ${queue.cwnd}, ${queue.ssthresh}, 0,
      ${queue.updatedAt})`);
};

const IdRows = Schema.Array(Schema.Struct({ id: Schema.String }));

/**
 * Where a resumed run goes: its own queue while that queue is active, else the first active queue
 * ("default" first), else its own queue anyway.
 */
export const resumeQueueFor = (db: ControlPlaneSqlite, queueId: string): string => {
  const [active] = Schema.decodeUnknownSync(IdRows)(
    db.all(sql`SELECT id FROM queues WHERE status = 'active'
      ORDER BY CASE id WHEN ${queueId} THEN 0 WHEN 'default' THEN 1 ELSE 2 END, id ASC LIMIT 1`),
  );
  return active?.id ?? queueId;
};

/** Put a queue back to work: active again, with its failure streak cleared. */
export const reactivateQueue = (db: ControlPlaneSqlite, queueId: string, at: string): void => {
  db.run(sql`UPDATE queues SET status = 'active', consecutive_failures = 0, updated_at = ${at} WHERE id = ${queueId}`);
};

const QueueAdmissionRows = Schema.Array(
  Schema.Struct({
    status: Schema.String,
    max_concurrency: Schema.Number,
    spend_cap_millicents: Schema.NullOr(Schema.Number),
    running: Schema.Number,
    spent: Schema.Number,
  }),
);

/**
 * Whether a queue may lease one more run: it is active, fewer than max_concurrency of its runs are
 * running, and its billed spend since `dayStartIso` (UTC midnight) is below spend_cap_millicents. A
 * NULL cap is no cap; a cap of 0 admits nothing.
 */
export const queueAdmitsClaim = (db: ControlPlaneSqlite, queueId: string, dayStartIso: string): boolean => {
  const [queue] = Schema.decodeUnknownSync(QueueAdmissionRows)(
    db.all(sql`SELECT q.status, q.max_concurrency, q.spend_cap_millicents,
        (SELECT COUNT(*) FROM factory_runs r WHERE r.queue_id = q.id AND r.status = 'running') AS running,
        (SELECT COALESCE(SUM(s.millicents), 0) FROM spend_entries s
          WHERE s.queue_id = q.id AND s.cost_kind = 'billed' AND s.created_at >= ${dayStartIso}) AS spent
      FROM queues q WHERE q.id = ${queueId}`),
  );
  if (!queue || queue.status !== "active" || queue.running >= queue.max_concurrency) return false;
  return queue.spend_cap_millicents === null || queue.spent < queue.spend_cap_millicents;
};
