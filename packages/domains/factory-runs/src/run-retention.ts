/**
 * Retention for closed-run history on the control-plane SQLite database (INV-DISPATCH-024, 025).
 * A run's journal, signals, activities and spans are pruned once the run has been in a terminal
 * status for longer than the retention period. Open runs keep all of their history, and the
 * append-only logs (factory_events, audit_log) are never touched.
 */
import { inArray, sql } from "drizzle-orm";
import { Data, Effect, Schema } from "effect";
import { describeSqliteFailure, type ControlPlaneSqlite } from "@tx-agent-kit/runtime";
import { TERMINAL_RUN_STATUSES } from "./run-state-machine";
import { runActivities, runSpans, workflowJournal, workflowSignals } from "./schema.control-plane";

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

export class RunRetentionError extends Data.TaggedError("RunRetentionError")<{
  readonly code: "conflict" | "db_error";
  readonly message: string;
}> {}

const IdRows = Schema.Array(Schema.Struct({ id: Schema.String }));

const closedStatusList = sql.join(
  TERMINAL_RUN_STATUSES.map((status) => sql`${status}`),
  sql`, `,
);

/** Up to `limit` runs closed before `cutoff` that still have history to prune. */
const closedRunsWithHistory = (tx: ControlPlaneSqlite, cutoff: string, limit: number): ReadonlyArray<string> =>
  Schema.decodeUnknownSync(IdRows)(
    tx.all(sql`SELECT r.id FROM factory_runs r
      WHERE r.status IN (${closedStatusList}) AND r.updated_at < ${cutoff}
        AND (EXISTS (SELECT 1 FROM workflow_journal WHERE run_id = r.id)
          OR EXISTS (SELECT 1 FROM workflow_signals WHERE run_id = r.id)
          OR EXISTS (SELECT 1 FROM run_activities WHERE run_id = r.id)
          OR EXISTS (SELECT 1 FROM run_spans WHERE run_id = r.id))
      ORDER BY r.updated_at ASC, r.id ASC
      LIMIT ${limit}`),
  ).map((row) => row.id);

/** Prune one batch in one transaction: the runs are chosen and their history deleted together. */
const pruneBatch = (
  db: ControlPlaneSqlite,
  cutoff: string,
  batchSize: number,
): { readonly runs: number; readonly deleted: PrunedHistoryCounts } =>
  db.transaction(
    (tx) => {
      const runIds = [...closedRunsWithHistory(tx, cutoff, batchSize)];
      if (runIds.length === 0) return { runs: 0, deleted: NONE_PRUNED };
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
): Effect.Effect<PruneClosedRunHistoryResult, RunRetentionError> =>
  Effect.try({
    try: () => {
      const cutoff = new Date(now.getTime() - retainDays * 86_400_000).toISOString();
      const limit = Math.max(1, Math.floor(batchSize));
      let prunedRuns = 0;
      let deleted = NONE_PRUNED;
      for (;;) {
        const batch = pruneBatch(db, cutoff, limit);
        prunedRuns += batch.runs;
        deleted = addCounts(deleted, batch.deleted);
        if (batch.runs < limit) return { prunedRuns, deleted };
      }
    },
    catch: (err) => new RunRetentionError(describeSqliteFailure("tx", err instanceof Error ? err : String(err))),
  });
