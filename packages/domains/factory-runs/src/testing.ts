import type { DatabaseSync } from "node:sqlite";
import { Effect, Schema } from "effect";
import { annotations } from "@domains/annotations/schema";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { rowBuilder } from "@factorify/testing";
import { openTestDb, run } from "@factorify/testing/testing";
import { openReviewGate } from "./approval-gates";
import { holdRunForReview } from "./control-plane-runs";
import type { SignalLimits } from "./durable-workflow";
import { findEntry, startEntry } from "./run-entries";
import { approvalGates, artifacts, factoryEvents, runActivities, runComparisons, runEnrichments, runMetrics, runSpans, workflowJournal, workflowSignals } from "./schema";

export const createFactoryEventsFactory = rowBuilder(factoryEvents);
export const createRunEnrichmentsFactory = rowBuilder(runEnrichments);
export const createWorkflowJournalFactory = rowBuilder(workflowJournal);
export const createRunSpansFactory = rowBuilder(runSpans);
export const createApprovalGatesFactory = rowBuilder(approvalGates);
export const createWorkflowSignalsFactory = rowBuilder(workflowSignals);
export const createRunActivitiesFactory = rowBuilder(runActivities);
export const createRunMetricsFactory = rowBuilder(runMetrics);
export const createArtifactsFactory = rowBuilder(artifacts);
export const createRunComparisonsFactory = rowBuilder(runComparisons);

/**
 * The control-plane factory_runs table exactly as the migrations leave it (the CREATE TABLE plus
 * the ensureColumns extras), for domain tests: the table has no control-plane Drizzle declaration
 * yet. drizzle-parity.test.ts in the application package holds this DDL equal to the migrated table.
 */
export const CONTROL_PLANE_RUNS_DDL = `CREATE TABLE factory_runs (
  id TEXT PRIMARY KEY,
  factory_id TEXT NOT NULL,
  queue_id TEXT NOT NULL,
  arm_id TEXT NOT NULL DEFAULT 'default',
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  current_stage TEXT NOT NULL DEFAULT '',
  priority TEXT NOT NULL DEFAULT 'normal',
  input_sha256 TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  timeline_ast_json TEXT,
  leased_by_worker TEXT,
  lease_expires_at TEXT,
  rubric_score REAL,
  blocker_count INTEGER DEFAULT 0,
  human_verdict TEXT,
  final_artifact_uri TEXT,
  final_artifact_sha256 TEXT,
  cost_millicents INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  published_at TEXT,
  parent_run_id TEXT,
  parent_stage_id TEXT,
  root_run_id TEXT,
  depth INTEGER NOT NULL DEFAULT 0,
  not_before TEXT,
  parent_close_policy TEXT,
  execution_timeout_sec INTEGER,
  required_capabilities TEXT,
  arm_reward REAL
)`;

export const createControlPlaneRunsTable = (raw: DatabaseSync): void => {
  raw.exec(CONTROL_PLANE_RUNS_DDL);
};

/**
 * An in-memory control-plane database for the durable workflow tests. The signal, gate, journal,
 * event and activity tables are created from their Drizzle definitions and factory_runs from the migrated DDL
 * (drizzle-parity.test.ts in the application package proves both match the live tables).
 * factories and rubrics have no control-plane Drizzle definition yet, so they get the columns these
 * functions use.
 */
export const openDurableWorkflowDb = () => {
  const opened = openTestDb(workflowSignals, approvalGates, workflowJournal, factoryEvents, runActivities, annotations, artifacts, runEnrichments, runComparisons);
  const { raw } = opened;
  createControlPlaneRunsTable(raw);
  // The live DDL keeps this index newest first, which Drizzle's index builder cannot declare; SQLite
  // walks it for signal queries, so the order of equal timestamps depends on it.
  raw.exec(`
    DROP INDEX idx_workflow_signals_run;
    CREATE INDEX idx_workflow_signals_run ON workflow_signals(run_id, created_at DESC);
  `);
  raw.exec(`
    CREATE TABLE factories (
      id TEXT PRIMARY KEY, default_rubric_id TEXT NOT NULL DEFAULT 'default', version TEXT NOT NULL DEFAULT '1',
      workflow_name TEXT, workflow_version INTEGER
    );
    CREATE TABLE rubrics (id TEXT PRIMARY KEY, pass_threshold REAL NOT NULL DEFAULT 85);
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

/** The worker a running run from `seedRun` is leased to, and the attempt it holds. */
export const seededHolder = { workerId: "w1", attempt: 0 } as const;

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
export const failureCode = <A, E extends { readonly code: string }>(effect: Effect.Effect<A, E>): Promise<string> =>
  run(effect.pipe(Effect.match({ onFailure: (error) => error.code, onSuccess: () => "succeeded" })));
