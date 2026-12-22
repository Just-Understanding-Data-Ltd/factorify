/**
 * Control-plane queue rows. Claim only takes runs whose queue row exists, so whatever enqueues a
 * run first makes sure its intake queue does. Takes the caller's Drizzle handle to join its
 * transaction. The queues table has no Drizzle definition yet.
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

const QueueAdmissionRows = Schema.Array(
  Schema.Struct({
    status: Schema.String,
    max_concurrency: Schema.Number,
    spend_cap_millicents: Schema.NullOr(Schema.Number),
    running: Schema.Number,
    /** Billed since midnight, and what the runs under way may still bill. */
    spent: Schema.Number,
  }),
);

/**
 * Whether a queue may lease one more run: it is active, fewer than max_concurrency of its runs are
 * running, and its billed spend since `dayStartIso` (UTC midnight), with what its running runs may still
 * spend under `perRunCapMillicents`, is below spend_cap_millicents. A NULL cap is no cap; a cap of 0
 * admits nothing.
 */
export const queueAdmitsClaim = (
  db: ControlPlaneSqlite,
  queueId: string,
  { dayStartIso, perRunCapMillicents }: { readonly dayStartIso: string; readonly perRunCapMillicents: number | null },
): boolean => {
  const [queue] = Schema.decodeUnknownSync(QueueAdmissionRows)(
    db.all(sql`SELECT q.status, q.max_concurrency, q.spend_cap_millicents,
        (SELECT COUNT(*) FROM factory_runs r WHERE r.queue_id = q.id AND r.status = 'running') AS running,
        (SELECT COALESCE(SUM(s.millicents), 0) FROM spend_entries s
          WHERE s.queue_id = q.id AND s.cost_kind = 'billed' AND s.created_at >= ${dayStartIso})
          + (SELECT COALESCE(SUM(MAX(0, ${perRunCapMillicents} - r.cost_millicents)), 0) FROM factory_runs r
            WHERE r.queue_id = q.id AND r.status = 'running') AS spent
      FROM queues q WHERE q.id = ${queueId}`),
  );
  if (!queue || queue.status !== "active" || queue.running >= queue.max_concurrency) return false;
  return queue.spend_cap_millicents === null || queue.spent < queue.spend_cap_millicents;
};
