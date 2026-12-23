/**
 * The rows of the queues. These functions take the caller's Drizzle handle, to join its transaction, and
 * throw what SQLite throws. A queue starts with its table's defaults, whoever makes it.
 */
import { eq, getTableColumns, sql } from "drizzle-orm";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { queues } from "./schema";

type QueueRow = typeof queues.$inferSelect;

interface IntakeQueue {
  readonly id: string;
  /** The table's default when absent. */
  readonly maxConcurrency?: number;
  readonly updatedAt: string;
}

/**
 * Create an active intake queue, unless it exists. A claim only takes runs whose queue has a row, so whatever
 * queues a run calls this first, in the same transaction and once nothing can refuse the run any more.
 */
export const ensureIntakeQueue = (db: ControlPlaneSqlite, { id, maxConcurrency, updatedAt }: IntakeQueue): void => {
  db.insert(queues)
    .values({ id, max_concurrency: maxConcurrency, ssthresh: maxConcurrency, updated_at: updatedAt })
    .onConflictDoNothing({ target: queues.id })
    .run();
};

/** What an operator says of a queue. A setting left out keeps its value, or is the table's default on a new queue. */
export interface QueueSettings {
  readonly id: string;
  readonly kind?: QueueRow["kind"] | undefined;
  readonly maxConcurrency?: number | undefined;
  /** Null is no cap. */
  readonly spendCapMillicents?: number | null | undefined;
}

/** Create a queue or change its settings, and answer its row. Its status and present limit stay as they are. */
export const upsertQueue = (
  db: ControlPlaneSqlite,
  { id, kind, maxConcurrency, spendCapMillicents }: QueueSettings,
  at: string,
): QueueRow | undefined => {
  const settings = { kind, max_concurrency: maxConcurrency, spend_cap_millicents: spendCapMillicents, updated_at: at };
  db.insert(queues)
    .values({ id, ssthresh: maxConcurrency, ...settings })
    .onConflictDoUpdate({ target: queues.id, set: settings })
    .run();
  return findQueue(db, id);
};

export const findQueue = (db: ControlPlaneSqlite, id: string): QueueRow | undefined =>
  db.select().from(queues).where(eq(queues.id, id)).get();

/**
 * How many runs of the queue in scope have a status. The builder leaves the table's name off a column in a select
 * list, so `queues.id` is written out.
 */
export const runsWith = (status: "running" | "queued") =>
  sql`(SELECT COUNT(*) FROM factory_runs r WHERE r.queue_id = queues.id AND r.status = ${status})`.mapWith(Number);

/** Every queue, with how many of its runs are running and how many are queued. */
export const listQueues = (db: ControlPlaneSqlite) =>
  db
    .select({ ...getTableColumns(queues), running: runsWith("running"), queued: runsWith("queued") })
    .from(queues)
    .orderBy(queues.kind, queues.id)
    .all();

/** False when there is no such queue. */
export const setQueueStatus = (db: ControlPlaneSqlite, id: string, status: "active" | "paused" | "draining", at: string): boolean =>
  Number(db.update(queues).set({ status, updated_at: at }).where(eq(queues.id, id)).run().changes) > 0;

/** A run of the queue passed, which ends any row of failures. */
export const clearQueueFailures = (db: ControlPlaneSqlite, queueId: string, at: string): void => {
  db.update(queues).set({ consecutive_failures: 0, last_failure_sig: null, updated_at: at }).where(eq(queues.id, queueId)).run();
};

/** Count a failure of the queue, and answer how many with this signature it has had in a row. */
export const countQueueFailure = (
  db: ControlPlaneSqlite,
  { queueId, signature, at }: { readonly queueId: string; readonly signature: string; readonly at: string },
): number => {
  const queue = findQueue(db, queueId);
  const failures = queue?.last_failure_sig === signature ? queue.consecutive_failures + 1 : 1;
  db.update(queues)
    .set({ consecutive_failures: failures, last_failure_sig: signature, updated_at: at })
    .where(eq(queues.id, queueId))
    .run();
  return failures;
};
