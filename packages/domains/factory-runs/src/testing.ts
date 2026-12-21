// Test-only row builders backed by @tx-agent-kit/testing.
import { DatabaseSync } from "node:sqlite";
import { getTableColumns, getTableName } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-sqlite";
import { getTableConfig, SQLiteDialect, type SQLiteTable } from "drizzle-orm/sqlite-core";
import { Effect, Schema } from "effect";
import { makeTableFactory } from "@tx-agent-kit/testing";
import type { SignalLimits } from "./durable-workflow";
import { factory_runs } from "./schema";
import {
  approvalGates,
  artifacts,
  factoryEvents,
  runActivities,
  runEnrichments,
  runMetrics,
  runSpans,
  workflowJournal,
  workflowSignals,
} from "./schema.control-plane";

export const factory_runsFactory = makeTableFactory(factory_runs, {
  required: ["tenantId"],
});

export const createFactoryRunsFactory = factory_runsFactory.buildInsert;

export const factoryEventsFactory = makeTableFactory(factoryEvents);

export const createFactoryEventsFactory = factoryEventsFactory.buildInsert;

export const runEnrichmentsFactory = makeTableFactory(runEnrichments);

export const createRunEnrichmentsFactory = runEnrichmentsFactory.buildInsert;

export const runActivitiesFactory = makeTableFactory(runActivities);

export const createRunActivitiesFactory = runActivitiesFactory.buildInsert;

export const workflowJournalFactory = makeTableFactory(workflowJournal);

export const createWorkflowJournalFactory = workflowJournalFactory.buildInsert;

export const approvalGatesFactory = makeTableFactory(approvalGates);

export const createApprovalGatesFactory = approvalGatesFactory.buildInsert;

export const workflowSignalsFactory = makeTableFactory(workflowSignals);

export const createWorkflowSignalsFactory = workflowSignalsFactory.buildInsert;
export const runMetricsFactory = makeTableFactory(runMetrics);

export const createRunMetricsFactory = runMetricsFactory.buildInsert;

export const artifactsFactory = makeTableFactory(artifacts);

export const createArtifactsFactory = artifactsFactory.buildInsert;

export const runSpansFactory = makeTableFactory(runSpans);

export const createRunSpansFactory = runSpansFactory.buildInsert;

export const testFactories = {
  "factory_runs": createFactoryRunsFactory,
  "factory_events": createFactoryEventsFactory,
  "run_enrichments": createRunEnrichmentsFactory,
  "run_activities": createRunActivitiesFactory,
  "workflow_journal": createWorkflowJournalFactory,
  "approval_gates": createApprovalGatesFactory,
  "workflow_signals": createWorkflowSignalsFactory,
  "run_metrics": createRunMetricsFactory,
  "artifacts": createArtifactsFactory,
  "run_spans": createRunSpansFactory,
};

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
  current_stage TEXT NOT NULL DEFAULT 'script',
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
  execution_timeout_sec INTEGER
)`;

export const createControlPlaneRunsTable = (raw: DatabaseSync): void => {
  raw.exec(CONTROL_PLANE_RUNS_DDL);
};

const dialect = new SQLiteDialect();

/**
 * Create a control-plane table from its Drizzle definition, unique constraints and indexes
 * (partial-index WHERE clauses included). drizzle-parity.test.ts in the application package holds
 * each definition equal to the live DDL, so the table is the one the control plane creates.
 */
export const createControlPlaneTable = (raw: DatabaseSync, table: SQLiteTable): void => {
  const name = getTableName(table);
  const config = getTableConfig(table);
  const columns = Object.values(getTableColumns(table)).map((column) => {
    const dflt = typeof column.default === "string" ? ` DEFAULT '${column.default}'` : "";
    const constraint = column.primary ? " PRIMARY KEY" : column.notNull ? " NOT NULL" : "";
    return `${column.name} ${column.getSQLType()}${constraint}${column.isUnique ? " UNIQUE" : ""}${dflt}`;
  });
  const uniques = config.uniqueConstraints.map(
    (unique) => `UNIQUE(${unique.columns.map((column) => column.name).join(", ")})`,
  );
  raw.exec(`CREATE TABLE ${name} (${[...columns, ...uniques].join(", ")})`);
  for (const index of config.indexes) {
    const on = index.config.columns.flatMap((column) => ("name" in column ? [column.name] : [])).join(", ");
    const where = index.config.where ? ` WHERE ${dialect.sqlToQuery(index.config.where).sql}` : "";
    raw.exec(`CREATE ${index.config.unique ? "UNIQUE " : ""}INDEX ${index.config.name} ON ${name}(${on})${where}`);
  }
};

/**
 * An in-memory control-plane database for the durable workflow tests. The signal, gate, journal and
 * event tables are created from their Drizzle definitions and factory_runs from the migrated DDL
 * (drizzle-parity.test.ts in the application package proves both match the live tables).
 * annotations, factories and rubrics have no control-plane Drizzle definition yet, so they get the
 * columns these functions use.
 */
export const openDurableWorkflowDb = () => {
  const raw = new DatabaseSync(":memory:");
  createControlPlaneTable(raw, workflowSignals);
  createControlPlaneTable(raw, approvalGates);
  createControlPlaneTable(raw, workflowJournal);
  createControlPlaneTable(raw, factoryEvents);
  createControlPlaneRunsTable(raw);
  // The live DDL keeps this index newest first, which Drizzle's index builder cannot declare; SQLite
  // walks it for signal queries, so the order of equal timestamps depends on it.
  raw.exec(`
    DROP INDEX idx_workflow_signals_run;
    CREATE INDEX idx_workflow_signals_run ON workflow_signals(run_id, created_at DESC);
  `);
  raw.exec(`
    CREATE TABLE annotations (
      id TEXT PRIMARY KEY, run_id TEXT NOT NULL, factory_id TEXT NOT NULL, verdict TEXT NOT NULL,
      reviewer TEXT NOT NULL, note TEXT, tags_json TEXT NOT NULL DEFAULT '[]',
      criterion_overrides_json TEXT NOT NULL DEFAULT '{}', ai_passed INTEGER, created_at TEXT NOT NULL
    );
    CREATE TABLE factories (
      id TEXT PRIMARY KEY, default_rubric_id TEXT NOT NULL DEFAULT 'default', version TEXT NOT NULL DEFAULT '1',
      stages_json TEXT NOT NULL DEFAULT '[]'
    );
    CREATE TABLE rubrics (id TEXT PRIMARY KEY, pass_threshold REAL NOT NULL DEFAULT 85);
  `);
  return { raw, db: drizzle({ client: raw }) };
};

/** The control plane's default signal bounds (config [runs]). */
export const signalLimits: SignalLimits = { maxOpenSignalsPerRun: 200, signalPayloadMaxBytes: 65_536 };

const RunState = Schema.Struct({
  status: Schema.String,
  current_stage: Schema.String,
  leased_by_worker: Schema.NullOr(Schema.String),
  human_verdict: Schema.NullOr(Schema.String),
});

export const seedRun = (
  raw: DatabaseSync,
  run: { readonly id: string; readonly factoryId?: string; readonly status?: string; readonly score?: number | null },
): void => {
  raw
    .prepare(
      `INSERT INTO factory_runs (id, factory_id, queue_id, title, input_sha256, manifest_json, status, current_stage,
         leased_by_worker, lease_expires_at, rubric_score, created_at, updated_at)
       VALUES (?, ?, 'default', 'Run', 'sha', '{}', ?, 'render', 'w1', '2099-01-01T00:00:00Z', ?, 'then', 'then')`,
    )
    .run(run.id, run.factoryId ?? "f1", run.status ?? "running", run.score ?? null);
};

/** The worker a running run from `seedRun` is leased to, and the attempt it holds. */
export const seededHolder = { workerId: "w1", attempt: 0 } as const;

export const runState = (raw: DatabaseSync, runId: string) =>
  Schema.decodeUnknownSync(RunState)(
    raw.prepare(`SELECT status, current_stage, leased_by_worker, human_verdict FROM factory_runs WHERE id = ?`).get(runId),
  );

/** The error code an effect fails with, or "succeeded". */
export const codeOf = <A, E extends { readonly code: string }>(effect: Effect.Effect<A, E>): Effect.Effect<string> =>
  effect.pipe(Effect.match({ onFailure: (error) => error.code, onSuccess: () => "succeeded" }));
