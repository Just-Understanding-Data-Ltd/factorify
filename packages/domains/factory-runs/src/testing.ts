import type { DatabaseSync } from "node:sqlite";
import { Effect, Schema } from "effect";
import { annotations } from "@domains/annotations/schema";
import { spendEntries, workspaceBudgets } from "@domains/spend/schema";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { rowBuilder } from "@factorify/testing";
import { openTestDb } from "@factorify/testing/testing";
import { openReviewGate } from "./approval-gates";
import { holdRunForReview } from "./control-plane-runs";
import type { SignalLimits } from "./durable-workflow";
import { findEntry, startEntry } from "./run-entries";
import {
  approvalGates,
  artifacts,
  factoryEvents,
  factoryRuns,
  runActivities,
  runClosings,
  runComparisons,
  runEnrichments,
  runExternalRefs,
  runMetrics,
  runSpans,
  workflowJournal,
  workflowSignals,
} from "./schema";

export const createFactoryRunsFactory = rowBuilder(factoryRuns);
export const createFactoryEventsFactory = rowBuilder(factoryEvents);
export const createWorkflowJournalFactory = rowBuilder(workflowJournal);
export const createRunEnrichmentsFactory = rowBuilder(runEnrichments);
export const createRunSpansFactory = rowBuilder(runSpans);
export const createApprovalGatesFactory = rowBuilder(approvalGates);
export const createWorkflowSignalsFactory = rowBuilder(workflowSignals);
export const createRunActivitiesFactory = rowBuilder(runActivities);
export const createRunMetricsFactory = rowBuilder(runMetrics);
export const createRunExternalRefsFactory = rowBuilder(runExternalRefs);
export const createArtifactsFactory = rowBuilder(artifacts);
export const createRunComparisonsFactory = rowBuilder(runComparisons);
export const createRunClosingsFactory = rowBuilder(runClosings);

export type RunRow = Partial<typeof factoryRuns.$inferInsert>;

/** Runs of factory `f1` in the default queue with these columns, unless a row says otherwise. */
export const insertRuns = (db: ControlPlaneSqlite, ...rows: ReadonlyArray<RunRow>): void => {
  for (const row of rows) db.insert(factoryRuns).values(createFactoryRunsFactory({ factory_id: "f1", queue_id: "default", manifest_json: "{}", ...row })).run();
};

/**
 * An in-memory control-plane database for the durable workflow tests. Its own tables are created from their
 * Drizzle definitions, which drizzle-parity.test.ts in the application package holds equal to the live tables. The domains
 * of factories, rubrics and arms build on this one, so their tables only get the columns that these functions use.
 */
export const openDurableWorkflowDb = () => {
  const opened = openTestDb(
    factoryRuns,
    workflowSignals,
    approvalGates,
    workflowJournal,
    factoryEvents,
    runActivities,
    runSpans,
    annotations,
    artifacts,
    runEnrichments,
    runComparisons,
    runExternalRefs,
    runClosings,
    // Whatever starts a run of a workspace asks what the workspace has left to spend.
    workspaceBudgets,
    spendEntries,
  );
  const { raw } = opened;
  // The live DDL keeps this index newest first, which Drizzle's index builder cannot declare; SQLite
  // walks it for signal queries, so the order of equal timestamps depends on it.
  raw.exec(`
    DROP INDEX idx_workflow_signals_run;
    CREATE INDEX idx_workflow_signals_run ON workflow_signals(run_id, created_at DESC);
  `);
  raw.exec(`
    CREATE TABLE factories (
      id TEXT PRIMARY KEY, default_rubric_id TEXT NOT NULL DEFAULT 'default', version TEXT NOT NULL DEFAULT '1',
      workflow_name TEXT, workflow_version INTEGER, payload_schema_json TEXT NOT NULL DEFAULT '[]', agents_json TEXT NOT NULL DEFAULT '[]',
      approval_mode TEXT NOT NULL DEFAULT 'needs_human_approve', chosen_approval_mode TEXT, unit_name TEXT
    );
    CREATE TABLE rubrics (id TEXT PRIMARY KEY, version TEXT NOT NULL DEFAULT '1', pass_threshold REAL NOT NULL DEFAULT 85, criteria_json TEXT NOT NULL DEFAULT '[]');
    CREATE TABLE bandit_arms (id TEXT PRIMARY KEY, factory_id TEXT NOT NULL, slug TEXT NOT NULL, status TEXT, parent_arm_id TEXT, optimizer TEXT, config_json TEXT NOT NULL DEFAULT '{}',
      trials INTEGER NOT NULL DEFAULT 0, total_cost_millicents INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL);
  `);
  return opened;
};

/** The control plane's default signal bounds (config [runs]). */
export const signalLimits: SignalLimits = { maxOpenSignalsPerRun: 200, signalPayloadMaxBytes: 65_536 };

const RunState = Schema.Struct({
  status: Schema.String,
  current_stage: Schema.String,
  leased_by_worker: Schema.NullOr(Schema.String),
  lease_expires_at: Schema.NullOr(Schema.String),
  human_verdict: Schema.NullOr(Schema.String),
  updated_at: Schema.String,
});

/** A run at its `render` step, held by worker `w1` whatever its status, so that a test sees who lets go of it. */
export const seedRun = (
  raw: DatabaseSync,
  run: {
    readonly id: string;
    readonly factoryId?: string;
    readonly status?: string;
    readonly score?: number;
    readonly attempts?: number;
    readonly parent?: string;
    readonly createdAt?: string;
    readonly timeoutSec?: number | null;
  },
): void => {
  const { id, factoryId = "f1", status = "running", score = null, attempts = 0, parent = null, createdAt = "then", timeoutSec = null } = run;
  raw
    .prepare(
      `INSERT INTO factory_runs (id, factory_id, queue_id, title, input_sha256, manifest_json, status, current_stage,
         leased_by_worker, lease_expires_at, rubric_score, attempts, parent_run_id, execution_timeout_sec, created_at, updated_at)
       VALUES (?, ?, 'default', 'Run', ?, '{"workflow":{"name":"article","version":1}}', ?, 'render', 'w1', '2099-01-01T00:00:00Z',
         ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, factoryId, `sha_${id}`, status, score, attempts, parent, timeoutSec, createdAt, createdAt);
};

/**
 * Put a running run down at a review, as its workflow does: the review is an entry of its journal, and
 * a gate waits for a reviewer. Returns the gate's approval id, or "" when the run could not be held.
 */
export const holdAtReview = (
  db: ControlPlaneSqlite,
  review: { readonly runId: string; readonly gateId: string; readonly factoryId?: string; readonly at?: string },
): string => {
  const { runId, gateId, factoryId = "f1", at = new Date().toISOString() } = review;
  if (!holdRunForReview(db, runId, gateId, at).ok) return "";
  if (!findEntry(db, runId, gateId)) {
    startEntry(db, { runId, name: gateId, kind: "review", attempt: 1, workerId: "w1", at, wait: { kind: "review", name: gateId } });
  }
  return openReviewGate(db, { runId, factoryId, gateId, reason: "Gate requires explicit human approval", at }).approvalId;
};

export const runState = (raw: DatabaseSync, runId: string) =>
  Schema.decodeUnknownSync(RunState)(
    raw
      .prepare(`SELECT status, current_stage, leased_by_worker, lease_expires_at, human_verdict, updated_at FROM factory_runs WHERE id = ?`)
      .get(runId),
  );

const SignalStates = Schema.Array(
  Schema.Struct({ signal_name: Schema.String, status: Schema.String, sender: Schema.String, note: Schema.NullOr(Schema.String) }),
);

/** A run's signals in the order they were recorded. */
export const signalsOf = (raw: DatabaseSync, runId: string) =>
  Schema.decodeUnknownSync(SignalStates)(
    raw.prepare(`SELECT signal_name, status, sender, note FROM workflow_signals WHERE run_id = ? ORDER BY rowid`).all(runId),
  );

const EventRows = Schema.Array(
  Schema.Struct({ event_type: Schema.String, actor: Schema.String, payload_json: Schema.fromJsonString(Schema.JsonObject) }),
);

/** A run's events in append order, each with what its payload says. */
export const eventsOf = (raw: DatabaseSync, runId: string) =>
  Schema.decodeUnknownSync(EventRows)(
    raw.prepare(`SELECT event_type, actor, payload_json FROM factory_events WHERE run_id = ? ORDER BY rowid`).all(runId),
  ).map(({ event_type, actor, payload_json }) => ({ ...payload_json, type: event_type, actor }));

/** The error code an effect fails with, or "succeeded". */
export const failureCode = <A, E extends { readonly code: string }>(effect: Effect.Effect<A, E>): Effect.Effect<string> =>
  effect.pipe(Effect.match({ onFailure: (error) => error.code, onSuccess: () => "succeeded" }));
