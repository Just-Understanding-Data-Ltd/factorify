/**
 * Control-plane queue rows. Claim only takes runs whose queue row exists, so whatever enqueues a
 * run first makes sure its intake queue does. Takes the caller's Drizzle handle to join its
 * transaction. The queues table has no Drizzle definition yet.
 */
import { sql } from "drizzle-orm";
import { Schema } from "effect";
import type { ControlPlaneSqlite } from "@tx-agent-kit/runtime";
import { type AdaptiveSettings, applyCompletion, applyCongestion, type CongestionSignal, currentLimit, type LimitState } from "./adaptive";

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

/** How many of a queue's runs may run at once: its own limit while queues are `adaptive`, else its maximum. */
export const queueLimit = (
  { min_concurrency, max_concurrency, cwnd }: { readonly min_concurrency: number; readonly max_concurrency: number; readonly cwnd: number },
  adaptive: boolean,
): number => (adaptive ? currentLimit({ minConcurrency: min_concurrency, maxConcurrency: max_concurrency, cwnd }) : max_concurrency);

const QueueAdmissionRows = Schema.Array(
  Schema.Struct({
    status: Schema.String,
    min_concurrency: Schema.Number,
    max_concurrency: Schema.Number,
    cwnd: Schema.Number,
    spend_cap_millicents: Schema.NullOr(Schema.Number),
    running: Schema.Number,
    /** Billed since midnight, and what the runs under way may still bill. */
    spent: Schema.Number,
  }),
);

/**
 * Whether a queue may lease one more run: it is active, fewer than max_concurrency of its runs are
 * running (or fewer than its own limit, when queues are `adaptive`), and its billed spend since `dayStartIso` (UTC midnight), with what its running runs may still
 * spend under `perRunCapMillicents`, is below spend_cap_millicents. A NULL cap is no cap; a cap of 0
 * admits nothing.
 */
export const queueAdmitsClaim = (
  db: ControlPlaneSqlite,
  queueId: string,
  { dayStartIso, perRunCapMillicents, adaptive }: {
    readonly dayStartIso: string;
    readonly perRunCapMillicents: number | null;
    readonly adaptive: boolean;
  },
): boolean => {
  const [queue] = Schema.decodeUnknownSync(QueueAdmissionRows)(
    db.all(sql`SELECT q.status, q.min_concurrency, q.max_concurrency, q.cwnd, q.spend_cap_millicents,
        (SELECT COUNT(*) FROM factory_runs r WHERE r.queue_id = q.id AND r.status = 'running') AS running,
        (SELECT COALESCE(SUM(s.millicents), 0) FROM spend_entries s
          WHERE s.queue_id = q.id AND s.cost_kind = 'billed' AND s.created_at >= ${dayStartIso})
          + (SELECT COALESCE(SUM(MAX(0, ${perRunCapMillicents} - r.cost_millicents)), 0) FROM factory_runs r
            WHERE r.queue_id = q.id AND r.status = 'running') AS spent
      FROM queues q WHERE q.id = ${queueId}`),
  );
  if (!queue || queue.status !== "active" || queue.running >= queueLimit(queue, adaptive)) return false;
  return queue.spend_cap_millicents === null || queue.spent < queue.spend_cap_millicents;
};

const LimitRows = Schema.Array(
  Schema.Struct({
    min_concurrency: Schema.Number,
    max_concurrency: Schema.Number,
    cwnd: Schema.Number,
    ssthresh: Schema.Number,
    healthy_streak: Schema.Number,
    cooldown_until: Schema.NullOr(Schema.String),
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
    db.all(sql`SELECT q.min_concurrency, q.max_concurrency, q.cwnd, q.ssthresh, q.healthy_streak, q.cooldown_until, q.last_signal,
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
    cooldownUntil: row.cooldown_until,
    lastSignal: row.last_signal,
  };
  const after =
    signal === undefined
      ? applyCompletion(before, settings, { running: row.running + 1, at })
      : applyCongestion(before, settings, signal, ended);
  if (after === before) return undefined;
  db.run(sql`UPDATE queues SET cwnd = ${after.cwnd}, ssthresh = ${after.ssthresh}, healthy_streak = ${after.healthyStreak},
    cooldown_until = ${after.cooldownUntil}, last_signal = ${after.lastSignal}, updated_at = ${at} WHERE id = ${queueId}`);
  const [from, to] = [currentLimit(before), currentLimit(after)];
  return from === to ? undefined : { from, to, signal: signal ?? null };
};
