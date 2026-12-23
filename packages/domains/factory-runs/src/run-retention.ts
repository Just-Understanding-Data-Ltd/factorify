/**
 * Retention for closed-run history on the control-plane SQLite database (INV-DISPATCH-024, 025).
 * A run's journal, signals, activities and spans are pruned once the run has been in a terminal
 * status for longer than the retention period. Open runs keep all of their history, and the
 * append-only logs (factory_events, audit_log) are never touched.
 */
import { and, inArray, sql } from "drizzle-orm";
import { Effect } from "effect";
import { attempt, type ControlPlaneError, type ControlPlaneSqlite, idsOf } from "@factorify/runtime";
import { TERMINAL_RUN_STATUSES } from "./run-status";
import { factoryRuns, runActivities, runSpans, workflowJournal, workflowSignals } from "./schema";

/** Rows deleted per history table. */
export interface PrunedHistoryCounts {
  readonly workflow_journal: number;
  readonly workflow_signals: number;
  readonly run_activities: number;
  readonly run_spans: number;
}

const NONE_PRUNED: PrunedHistoryCounts = { workflow_journal: 0, workflow_signals: 0, run_activities: 0, run_spans: 0 };

const addCounts = (a: PrunedHistoryCounts, b: PrunedHistoryCounts): PrunedHistoryCounts => ({
  workflow_journal: a.workflow_journal + b.workflow_journal,
  workflow_signals: a.workflow_signals + b.workflow_signals,
  run_activities: a.run_activities + b.run_activities,
  run_spans: a.run_spans + b.run_spans,
});

export interface PruneClosedRunHistoryOptions {
  readonly now: Date;
  /** History of a run closed more than this many days before `now` is pruned. */
  readonly retainDays: number;
  /** Runs pruned per transaction, so one sweep never holds the write lock for long. */
  readonly batchSize: number;
}

export interface PruneClosedRunHistoryResult {
  readonly prunedRuns: number;
  readonly deleted: PrunedHistoryCounts;
}

/** Up to `limit` runs closed before `cutoff` that still have history to prune. */
const closedRunsWithHistory = (tx: ControlPlaneSqlite, cutoff: string, limit: number): ReadonlyArray<string> =>
  idsOf(
    tx,
    sql`SELECT r.id FROM factory_runs r
      WHERE r.status IN ${TERMINAL_RUN_STATUSES} AND r.updated_at < ${cutoff}
        AND (EXISTS (SELECT 1 FROM workflow_journal WHERE run_id = r.id)
          OR EXISTS (SELECT 1 FROM workflow_signals WHERE run_id = r.id)
          OR EXISTS (SELECT 1 FROM run_activities WHERE run_id = r.id)
          OR EXISTS (SELECT 1 FROM run_spans WHERE run_id = r.id))
      ORDER BY r.updated_at ASC, r.id ASC
      LIMIT ${limit}`,
  );

/** Prune one batch in one transaction: the runs are chosen and their history deleted together. */
const pruneBatch = (
  db: ControlPlaneSqlite,
  { cutoff, batchSize, at }: { readonly cutoff: string; readonly batchSize: number; readonly at: string },
): { readonly runs: number; readonly deleted: PrunedHistoryCounts } =>
  db.transaction(
    (tx) => {
      const runIds = [...closedRunsWithHistory(tx, cutoff, batchSize)];
      if (runIds.length === 0) return { runs: 0, deleted: NONE_PRUNED };
      // Resumed, a run without its journal would do all of it again.
      tx.update(factoryRuns)
        .set({ history_pruned_at: at })
        .where(and(inArray(factoryRuns.id, runIds), sql`EXISTS (SELECT 1 FROM workflow_journal WHERE run_id = ${factoryRuns.id} AND status = 'completed')`))
        .run();
      const changes = (result: { readonly changes: number | bigint }) => Number(result.changes);
      return {
        runs: runIds.length,
        deleted: {
          workflow_journal: changes(tx.delete(workflowJournal).where(inArray(workflowJournal.run_id, runIds)).run()),
          workflow_signals: changes(tx.delete(workflowSignals).where(inArray(workflowSignals.run_id, runIds)).run()),
          run_activities: changes(tx.delete(runActivities).where(inArray(runActivities.run_id, runIds)).run()),
          run_spans: changes(tx.delete(runSpans).where(inArray(runSpans.run_id, runIds)).run()),
        },
      };
    },
    { behavior: "immediate" },
  );

/**
 * Delete the journal, signals, activities and spans of every run that reached a terminal status
 * (by its updated_at) more than `retainDays` before `now`, `batchSize` runs per transaction.
 */
export const pruneClosedRunHistory = (
  db: ControlPlaneSqlite,
  { now, retainDays, batchSize }: PruneClosedRunHistoryOptions,
): Effect.Effect<PruneClosedRunHistoryResult, ControlPlaneError> =>
  attempt("tx", () => {
    const cutoff = new Date(now.getTime() - retainDays * 86_400_000).toISOString();
    const limit = Math.max(1, Math.floor(batchSize));
    let prunedRuns = 0;
    let deleted = NONE_PRUNED;
    for (;;) {
      const batch = pruneBatch(db, { cutoff, batchSize: limit, at: now.toISOString() });
      prunedRuns += batch.runs;
      deleted = addCounts(deleted, batch.deleted);
      if (batch.runs < limit) return { prunedRuns, deleted };
    }
  });
