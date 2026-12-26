/**
 * How much of a queue may run. These functions take the caller's Drizzle handle, to join its transaction. They
 * count runs and spend in SQL text, so that this domain does not depend on the two that own those tables.
 */
import { and, eq, getTableColumns, isNotNull, sql } from "drizzle-orm";
import { type ControlPlaneSqlite, countOf } from "@factorify/runtime";
import { type AdaptiveSettings, applyCompletion, applyCongestion, type CongestionSignal, currentLimit, type LimitState } from "./adaptive";
import { isSlowed } from "./api";
import { runsWith } from "./queue-rows";
import { queues } from "./schema";

/** What decides how much of a queue may run at once, besides the queue's own numbers. */
export interface QueueRules {
  readonly adaptive: boolean;
  /** After this many identical failures in a row a queue runs one at a time, until one passes, waits for a person or fails otherwise. */
  readonly repeatedFailures: number;
  /** A queue whose runs each work for another factory. How one of them ends says nothing of the others, so it always takes its maximum. */
  readonly neverSlowed?: string;
}

/**
 * How many of a queue's runs may run at once: its own limit while queues are `adaptive`, else its maximum. A
 * failure never stops a queue, but one that keeps coming back slows it to one run, so that whatever is
 * broken does not cost all the runs behind it, and the first one that passes brings it back.
 */
export const queueLimit = (
  queue: { readonly id: string; readonly min_concurrency: number; readonly max_concurrency: number; readonly cwnd: number; readonly consecutive_failures: number },
  { adaptive, repeatedFailures, neverSlowed }: QueueRules,
): number => {
  if (queue.id === neverSlowed) return queue.max_concurrency;
  if (isSlowed(queue, repeatedFailures)) return Math.min(1, queue.max_concurrency);
  return adaptive
    ? currentLimit({ minConcurrency: queue.min_concurrency, maxConcurrency: queue.max_concurrency, cwnd: queue.cwnd })
    : queue.max_concurrency;
};

/** Why a queue leases no run now. */
export type QueueRefusal =
  | { readonly reason: "missing" | "paused" | "draining" }
  | { readonly reason: "full"; readonly running: number; readonly limit: number }
  | { readonly reason: "spent"; readonly spentMillicents: number; readonly capMillicents: number };

/** What the runs of a queue were billed since `dayStartIso` (UTC midnight), in a query on `queues`. */
const billedSince = (dayStartIso: string) => sql`(SELECT COALESCE(SUM(s.millicents), 0) FROM spend_entries s
  WHERE s.queue_id = queues.id AND s.cost_kind = 'billed' AND s.created_at >= ${dayStartIso})`;

/**
 * What stops a queue from leasing one more run, or undefined when nothing does: it is active, fewer of its
 * runs are running than `queueLimit` allows, and its billed spend since `dayStartIso` (UTC midnight), with
 * what its running runs may still spend under `perRunCapMillicents`, is below spend_cap_millicents. A NULL
 * cap is no cap; a cap of 0 admits nothing.
 */
export const queueRefusal = (
  db: ControlPlaneSqlite,
  queueId: string,
  { dayStartIso, perRunCapMillicents, rules }: {
    readonly dayStartIso: string;
    readonly perRunCapMillicents: number | null;
    readonly rules: QueueRules;
  },
): QueueRefusal | undefined => {
  const queue = db
    .select({
      ...getTableColumns(queues),
      running: runsWith("running"),
      /** Billed since midnight, and what the runs under way may still bill. */
      spent: sql`${billedSince(dayStartIso)}
        + (SELECT COALESCE(SUM(MAX(0, ${perRunCapMillicents} - r.cost_millicents)), 0) FROM factory_runs r
          WHERE r.queue_id = queues.id AND r.status = 'running')`.mapWith(Number),
    })
    .from(queues)
    .where(eq(queues.id, queueId))
    .get();
  if (!queue) return { reason: "missing" };
  if (queue.status !== "active") return { reason: queue.status === "draining" ? "draining" : "paused" };
  const { running, spent: spentMillicents, spend_cap_millicents: capMillicents } = queue;
  const limit = queueLimit(queue, rules);
  if (running >= limit) return { reason: "full", running, limit };
  return capMillicents !== null && spentMillicents >= capMillicents ? { reason: "spent", spentMillicents, capMillicents } : undefined;
};

/** What is left of a queue's own cap on what is billed since `dayStartIso` (UTC midnight); undefined when it has none. */
export const queueSpendLeft = (db: ControlPlaneSqlite, queueId: string, dayStartIso: string): number | undefined =>
  db
    .select({
      left: sql`queues.spend_cap_millicents - ${billedSince(dayStartIso)}`.mapWith(Number),
    })
    .from(queues)
    .where(and(eq(queues.id, queueId), isNotNull(queues.spend_cap_millicents)))
    .get()?.left;

/** Billed over all queues since `dayStartIso` (UTC midnight), with what the runs under way may still bill under `perRunCapMillicents`. */
export const spentToday = (
  db: ControlPlaneSqlite,
  { dayStartIso, perRunCapMillicents }: { readonly dayStartIso: string; readonly perRunCapMillicents: number | null },
): number =>
  countOf(
    db,
    sql`SELECT (SELECT COALESCE(SUM(millicents), 0) FROM spend_entries WHERE cost_kind = 'billed' AND created_at >= ${dayStartIso})
      + (SELECT COALESCE(SUM(MAX(0, ${perRunCapMillicents} - cost_millicents)), 0) FROM factory_runs WHERE status = 'running') AS n`,
  );

/** What one attempt that just ended says about its queue. */
interface EndedAttempt {
  readonly queueId: string;
  readonly startedAt: string;
  readonly at: string;
  /** The outside said it is too much, and how. */
  readonly signal: CongestionSignal | undefined;
  /** It ended its run well. Without a signal, anything else leaves the limit alone. */
  readonly good: boolean;
}

interface LimitChange {
  readonly from: number;
  readonly to: number;
  /** Null when the limit went up. */
  readonly signal: CongestionSignal | null;
}

/**
 * Adjust an adaptive queue's limit in the transaction that ended the attempt, once its run no longer counts
 * as running. Answers the change, when there is one.
 */
export const adjustQueueLimit = (db: ControlPlaneSqlite, settings: AdaptiveSettings, ended: EndedAttempt): LimitChange | undefined => {
  const { queueId, at, signal, good } = ended;
  if (signal === undefined && !good) return undefined;
  const row = db
    .select({ ...getTableColumns(queues), running: runsWith("running") })
    .from(queues)
    .where(eq(queues.id, queueId))
    .get();
  if (!row) return undefined;
  const before: LimitState = {
    minConcurrency: row.min_concurrency,
    maxConcurrency: row.max_concurrency,
    cwnd: row.cwnd,
    ssthresh: row.ssthresh,
    healthyStreak: row.healthy_streak,
    shrunkAt: row.shrunk_at,
    lastSignal: row.last_signal,
  };
  const after =
    signal === undefined
      ? applyCompletion(before, settings, { running: row.running + 1, at })
      : applyCongestion(before, settings, signal, ended);
  if (after === before) return undefined;
  db.update(queues)
    .set({
      cwnd: after.cwnd,
      ssthresh: after.ssthresh,
      healthy_streak: after.healthyStreak,
      shrunk_at: after.shrunkAt,
      last_signal: after.lastSignal,
      updated_at: at,
    })
    .where(eq(queues.id, queueId))
    .run();
  const [from, to] = [currentLimit(before), currentLimit(after)];
  return from === to ? undefined : { from, to, signal: signal ?? null };
};
