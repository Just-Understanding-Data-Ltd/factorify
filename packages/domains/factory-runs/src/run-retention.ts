/**
 * Retention for closed-run history on the control-plane SQLite database (INV-DISPATCH-024, 025, 106).
 * A run's journal, signals, activities and spans are pruned once the run has been in a terminal
 * status for longer than the retention period. Open runs keep all of their history, and the
 * append-only logs (factory_events, audit_log) are never touched.
 */
import { and, asc, eq, exists, gt, inArray, lt, or, type SQL, sql } from "drizzle-orm";
import { Effect, Record } from "effect";
import { type ControlPlaneError, type ControlPlaneSqlite, DAY_MS, inTransaction } from "@factorify/runtime";
import { TERMINAL_RUN_STATUSES } from "./run-status";
import { factoryRuns, runActivities, runSpans, workflowJournal, workflowSignals } from "./schema";

/** The history of a run: every table that retention empties, by its name in the database. */
const HISTORY = { workflow_journal: workflowJournal, workflow_signals: workflowSignals, run_activities: runActivities, run_spans: runSpans };

/** Rows deleted per history table. */
type PrunedHistoryCounts = { readonly [Table in keyof typeof HISTORY]: number };

const NONE_PRUNED: PrunedHistoryCounts = Record.map(HISTORY, () => 0);

const addCounts = (a: PrunedHistoryCounts, b: PrunedHistoryCounts): PrunedHistoryCounts => Record.map(a, (count, table) => count + b[table]);

interface PruneClosedRunHistoryOptions {
  readonly now: Date;
  /** History of a run closed more than this many days before `now` is pruned. */
  readonly retainDays: number;
  /** Runs pruned per transaction, so one sweep never holds the write lock for long. */
  readonly batchSize: number;
}

interface PruneClosedRunHistoryResult {
  readonly prunedRuns: number;
  readonly deleted: PrunedHistoryCounts;
}

/**
 * Prune the next runs, by id, that were closed before `cutoff`, in one transaction: they are chosen and their history
 * deleted together. `next` is where the batch after it goes on, and undefined when this was the last.
 */
const pruneBatch = (
  db: ControlPlaneSqlite,
  { after, cutoff, batchSize, at }: { readonly after: string; readonly cutoff: string; readonly batchSize: number; readonly at: string },
): Effect.Effect<{ readonly next: string | undefined; readonly runs: number; readonly deleted: PrunedHistoryCounts }, ControlPlaneError> =>
  inTransaction(db, (tx) => {
    const idsOf = (where: SQL | undefined) =>
      tx.select({ id: factoryRuns.id }).from(factoryRuns).where(where).orderBy(asc(factoryRuns.id)).limit(batchSize).all().map(({ id }) => id);
    // `+` keeps SQLite from starting with every closed run each time.
    const closed = idsOf(and(gt(factoryRuns.id, after), sql`+${factoryRuns.status} IN ${TERMINAL_RUN_STATUSES}`, lt(factoryRuns.updated_at, cutoff)));
    const withHistory = Object.values(HISTORY).map((table) => exists(tx.select({ run_id: table.run_id }).from(table).where(eq(table.run_id, factoryRuns.id))));
    const runIds = idsOf(and(inArray(factoryRuns.id, closed), or(...withHistory)));
    const next = closed[batchSize - 1];
    if (runIds.length === 0) return { next, runs: 0, deleted: NONE_PRUNED };
    const finishedSteps = tx
      .select({ id: workflowJournal.id })
      .from(workflowJournal)
      .where(and(eq(workflowJournal.run_id, factoryRuns.id), eq(workflowJournal.status, "completed")));
    // Resumed, a run without its journal would do all of it again.
    tx.update(factoryRuns)
      .set({ history_pruned_at: at })
      .where(and(inArray(factoryRuns.id, runIds), exists(finishedSteps)))
      .run();
    return {
      next,
      runs: runIds.length,
      deleted: Record.map(HISTORY, (table) => Number(tx.delete(table).where(inArray(table.run_id, runIds)).run().changes)),
    };
  });

/**
 * Delete the journal, signals, activities and spans of every run that reached a terminal status
 * (by its updated_at) more than `retainDays` before `now`, `batchSize` runs per transaction.
 */
export const pruneClosedRunHistory = (
  db: ControlPlaneSqlite,
  { now, retainDays, batchSize }: PruneClosedRunHistoryOptions,
): Effect.Effect<PruneClosedRunHistoryResult, ControlPlaneError> =>
  Effect.gen(function* () {
    const cutoff = new Date(now.getTime() - retainDays * DAY_MS).toISOString();
    let after = "";
    let prunedRuns = 0;
    let deleted = NONE_PRUNED;
    for (;;) {
      const batch = yield* pruneBatch(db, { after, cutoff, batchSize, at: now.toISOString() });
      prunedRuns += batch.runs;
      deleted = addCounts(deleted, batch.deleted);
      if (batch.next === undefined) return { prunedRuns, deleted };
      after = batch.next;
      // Requests are answered between two batches.
      yield* Effect.yieldNow;
    }
  });
