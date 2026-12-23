/**
 * How much of a queue may run. These functions take the caller's Drizzle handle, to join its transaction. They
 * count runs and spend in SQL text, so that this domain does not depend on the two that own those tables.
 */
import { sql } from "drizzle-orm";
import { Schema } from "effect";
import { type ControlPlaneSqlite, countOf } from "@factorify/runtime";
import { type AdaptiveSettings, applyCompletion, applyCongestion, type CongestionSignal, currentLimit, type LimitState } from "./adaptive";

/** What decides how much of a queue may run at once, besides the queue's own numbers. */
export interface QueueRules {
  readonly adaptive: boolean;
  /** After this many identical failures in a row a queue runs one at a time, until one passes or fails otherwise. */
  readonly repeatedFailures: number;
}

/**
 * How many of a queue's runs may run at once: its own limit while queues are `adaptive`, else its maximum. A
 * failure never stops a queue, but one that keeps coming back slows it to one run, so that whatever is
 * broken does not cost all the runs behind it, and the first one that passes brings it back.
 */
export const queueLimit = (
  queue: { readonly min_concurrency: number; readonly max_concurrency: number; readonly cwnd: number; readonly consecutive_failures: number },
  { adaptive, repeatedFailures }: QueueRules,
): number => {
  if (queue.consecutive_failures >= Math.max(1, repeatedFailures)) return Math.min(1, queue.max_concurrency);
  return adaptive
    ? currentLimit({ minConcurrency: queue.min_concurrency, maxConcurrency: queue.max_concurrency, cwnd: queue.cwnd })
    : queue.max_concurrency;
};

const QueueAdmissionRows = Schema.Array(
  Schema.Struct({
    status: Schema.String,
    min_concurrency: Schema.Number,
    max_concurrency: Schema.Number,
    cwnd: Schema.Number,
    consecutive_failures: Schema.Number,
    spend_cap_millicents: Schema.NullOr(Schema.Number),
    running: Schema.Number,
    /** Billed since midnight, and what the runs under way may still bill. */
    spent: Schema.Number,
  }),
);

const SpendLeftRows = Schema.Array(Schema.Struct({ millicents: Schema.Number }));

/** Why a queue leases no run now. */
export type QueueRefusal =
  | { readonly reason: "missing" | "paused" | "draining" }
  | { readonly reason: "full"; readonly running: number; readonly limit: number }
  | { readonly reason: "spent"; readonly spentMillicents: number; readonly capMillicents: number };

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
  const [queue] = Schema.decodeUnknownSync(QueueAdmissionRows)(
    db.all(sql`SELECT q.status, q.min_concurrency, q.max_concurrency, q.cwnd, q.consecutive_failures, q.spend_cap_millicents,
        (SELECT COUNT(*) FROM factory_runs r WHERE r.queue_id = q.id AND r.status = 'running') AS running,
        (SELECT COALESCE(SUM(s.millicents), 0) FROM spend_entries s
          WHERE s.queue_id = q.id AND s.cost_kind = 'billed' AND s.created_at >= ${dayStartIso})
          + (SELECT COALESCE(SUM(MAX(0, ${perRunCapMillicents} - r.cost_millicents)), 0) FROM factory_runs r
            WHERE r.queue_id = q.id AND r.status = 'running') AS spent
      FROM queues q WHERE q.id = ${queueId}`),
  );
  if (!queue) return { reason: "missing" };
  if (queue.status !== "active") return { reason: queue.status === "draining" ? "draining" : "paused" };
  const { running, spent: spentMillicents, spend_cap_millicents: capMillicents } = queue;
  const limit = queueLimit(queue, rules);
  if (running >= limit) return { reason: "full", running, limit };
  return capMillicents !== null && spentMillicents >= capMillicents ? { reason: "spent", spentMillicents, capMillicents } : undefined;
};

/** What is left of a queue's own cap on what is billed since `dayStartIso` (UTC midnight); undefined when it has none. */
export const queueSpendLeft = (db: ControlPlaneSqlite, queueId: string, dayStartIso: string): number | undefined =>
  Schema.decodeUnknownSync(SpendLeftRows)(
    db.all(sql`SELECT q.spend_cap_millicents - (SELECT COALESCE(SUM(s.millicents), 0) FROM spend_entries s
        WHERE s.queue_id = q.id AND s.cost_kind = 'billed' AND s.created_at >= ${dayStartIso}) AS millicents
      FROM queues q WHERE q.id = ${queueId} AND q.spend_cap_millicents IS NOT NULL`),
  )[0]?.millicents;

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

const LimitRows = Schema.Array(
  Schema.Struct({
    min_concurrency: Schema.Number,
    max_concurrency: Schema.Number,
    cwnd: Schema.Number,
    ssthresh: Schema.Number,
    healthy_streak: Schema.Number,
    shrunk_at: Schema.NullOr(Schema.String),
    last_signal: Schema.NullOr(Schema.String),
    running: Schema.Number,
  }),
);

/** What one attempt that just ended says about its queue. */
export interface EndedAttempt {
  readonly queueId: string;
  readonly startedAt: string;
  readonly at: string;
  /** The outside said it is too much, and how. */
  readonly signal: CongestionSignal | undefined;
  /** It ended its run well. Without a signal, anything else leaves the limit alone. */
  readonly good: boolean;
}

export interface LimitChange {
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
  const [row] = Schema.decodeUnknownSync(LimitRows)(
    db.all(sql`SELECT q.min_concurrency, q.max_concurrency, q.cwnd, q.ssthresh, q.healthy_streak, q.shrunk_at, q.last_signal,
        (SELECT COUNT(*) FROM factory_runs r WHERE r.queue_id = q.id AND r.status = 'running') AS running
      FROM queues q WHERE q.id = ${queueId}`),
  );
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
  db.run(sql`UPDATE queues SET cwnd = ${after.cwnd}, ssthresh = ${after.ssthresh}, healthy_streak = ${after.healthyStreak},
    shrunk_at = ${after.shrunkAt}, last_signal = ${after.lastSignal}, updated_at = ${at} WHERE id = ${queueId}`);
  const [from, to] = [currentLimit(before), currentLimit(after)];
  return from === to ? undefined : { from, to, signal: signal ?? null };
};
