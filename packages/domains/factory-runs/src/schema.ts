import { sql } from "drizzle-orm";
import { index, integer, real, sqliteTable, text, unique, uniqueIndex } from "drizzle-orm/sqlite-core";
import { PLACE_SQL } from "./published-file";

/**
 * Tables of the control plane's SQLite database. Property keys equal the column names, so a selected row is the
 * snake_case record the control-plane HTTP API already serves. The columns, defaults and indexes
 * match the hand-written DDL in packages/application/src/platform/db/migrations.ts, which
 * drizzle-parity.test.ts checks until Drizzle migrations own this database. The DDL sorts some
 * index columns DESC (idx_events_keyset, idx_events_type, idx_events_factory, both enrichment
 * indexes, idx_approvals_status and idx_workflow_signals_run); SQLite scans an index in either
 * direction, so these declarations list the columns only, and a Drizzle baseline migration would
 * have to add the directions.
 */

/** The append-only instrumentation event log. Triggers in the DDL reject UPDATE and DELETE. */
export const factoryEvents = sqliteTable(
  "factory_events",
  {
    event_id: text("event_id").primaryKey(),
    schema_version: text("schema_version").notNull(),
    event_type: text("event_type").notNull(),
    occurred_at: text("occurred_at").notNull(),
    source: text("source").notNull(),
    actor: text("actor").notNull(),
    trace_id: text("trace_id"),
    run_id: text("run_id"),
    factory_id: text("factory_id"),
    queue_id: text("queue_id"),
    stage_id: text("stage_id"),
    worker_id: text("worker_id"),
    session_id: text("session_id"),
    payload_json: text("payload_json").notNull().default("{}"),
  },
  (t) => [
    index("idx_events_keyset").on(t.occurred_at, t.event_id),
    index("idx_events_run").on(t.run_id, t.occurred_at),
    index("idx_events_type").on(t.event_type, t.occurred_at),
    index("idx_events_factory").on(t.factory_id, t.occurred_at),
  ],
);

/** What enrichers learned about a run's output, one row per enricher, artifact and schema version. */
export const runEnrichments = sqliteTable(
  "run_enrichments",
  {
    id: text("id").primaryKey(),
    run_id: text("run_id").notNull(),
    factory_id: text("factory_id").notNull(),
    enricher_id: text("enricher_id").notNull(),
    schema_version: text("schema_version").notNull().default("1.0.0"),
    artifact_sha256: text("artifact_sha256").notNull().default(""),
    transcript_text: text("transcript_text"),
    tags_json: text("tags_json").notNull().default("[]"),
    items_json: text("items_json").notNull().default("[]"),
    features_json: text("features_json").notNull().default("{}"),
    /** Old rows may hold an embedding. Nothing reads or writes it. */
    embedding_model: text("embedding_model"),
    embedding_json: text("embedding_json"),
    created_at: text("created_at").notNull(),
    updated_at: text("updated_at").notNull(),
  },
  (t) => [
    unique().on(t.run_id, t.enricher_id, t.artifact_sha256, t.schema_version),
    index("idx_enrichments_run").on(t.run_id, t.updated_at),
  ],
);

/**
 * The durable activity journal of a workflow run: one row per idempotency key, holding one
 * named entry of a typed workflow, a durable clock's wake time, or what a run of stages once kept.
 */
export const workflowJournal = sqliteTable(
  "workflow_journal",
  {
    id: text("id").primaryKey(),
    run_id: text("run_id").notNull(),
    activity_name: text("activity_name").notNull(),
    idempotency_key: text("idempotency_key").notNull().unique(),
    status: text("status").notNull(),
    result_json: text("result_json"),
    wake_at: text("wake_at"),
    created_at: text("created_at").notNull(),
    updated_at: text("updated_at").notNull(),
    /** Set only on a named entry of a typed workflow (run-entries.ts), as is everything below. */
    kind: text("kind", { enum: ["step", "eval", "review", "timer", "signal", "child"] }),
    /** Starts and finishes share one counter per run. */
    started_seq: integer("started_seq"),
    finished_seq: integer("finished_seq"),
    started_at: text("started_at"),
    finished_at: text("finished_at"),
    attempt: integer("attempt"),
    worker_id: text("worker_id"),
    duration_ms: real("duration_ms"),
    cost_millicents: integer("cost_millicents"),
    score: real("score"),
    blockers: integer("blockers"),
    artifact_json: text("artifact_json"),
    /** Who the step asked, with the settings they were given: one for each question. */
    agents_json: text("agents_json"),
    child_run_id: text("child_run_id"),
    /** What a wait was asked with, for the reviewer and for a rewind. */
    wait_json: text("wait_json"),
    /** 1 while the run is put down until this wait is answered. */
    awaited: integer("awaited"),
  },
  (t) => [
    index("idx_journal_due_clocks").on(t.status, t.wake_at),
    index("idx_journal_run").on(t.run_id, t.created_at),
  ],
);

/** A run suspended at a gate until a reviewer (or the auto-approve rule) decides. One pending gate per run and gate id. */
export const approvalGates = sqliteTable(
  "approval_gates",
  {
    id: text("id").primaryKey(),
    run_id: text("run_id").notNull(),
    factory_id: text("factory_id").notNull(),
    gate_id: text("gate_id").notNull(),
    mode: text("mode").notNull(),
    status: text("status").notNull().default("pending"),
    deferred_token: text("deferred_token").notNull(),
    decision: text("decision"),
    reviewer: text("reviewer"),
    note: text("note"),
    rewind_to_stage: text("rewind_to_stage"),
    created_at: text("created_at").notNull(),
    resolved_at: text("resolved_at"),
    /** What the reviewer said with the decision, in the annotations domain's table. */
    annotation_id: text("annotation_id"),
  },
  (t) => [
    index("idx_approvals_status").on(t.status, t.created_at),
    index("idx_approvals_run").on(t.run_id),
    uniqueIndex("idx_approvals_pending_unique").on(t.run_id, t.gate_id).where(sql`status = 'pending'`),
  ],
);

/** A named, durable message to a run: a waiter registered before it arrives, or a delivery buffered until one awaits. */
export const workflowSignals = sqliteTable(
  "workflow_signals",
  {
    id: text("id").primaryKey(),
    run_id: text("run_id").notNull(),
    stage_id: text("stage_id"),
    signal_name: text("signal_name").notNull(),
    deferred_token: text("deferred_token").notNull(),
    /** `refused`: it was sent before the workflow asked, and is not what the workflow then asked for. */
    status: text("status", { enum: ["waiting", "delivered", "consumed", "refused", "timed_out"] }).notNull().default("waiting"),
    payload_json: text("payload_json").notNull().default("{}"),
    sender: text("sender").notNull().default("operator"),
    note: text("note"),
    approval_id: text("approval_id"),
    created_at: text("created_at").notNull(),
    delivered_at: text("delivered_at"),
    consumed_at: text("consumed_at"),
    /** The sender's id for this send; a repeat with the same id returns the first signal. */
    request_id: text("request_id"),
  },
  (t) => [
    index("idx_workflow_signals_run").on(t.run_id, t.created_at),
    index("idx_workflow_signals_pending").on(t.run_id, t.signal_name, t.status),
    uniqueIndex("idx_workflow_signals_request").on(t.run_id, t.request_id).where(sql`request_id IS NOT NULL`),
  ],
);

/**
 * One attempt of a Temporal-style activity a run's stage scheduled: an agent turn, a plain
 * activity, or a child workflow (then `child_run_id` names the child run).
 */
export const runActivities = sqliteTable(
  "run_activities",
  {
    id: text("id").primaryKey(),
    run_id: text("run_id").notNull(),
    stage_id: text("stage_id").notNull(),
    activity_name: text("activity_name").notNull(),
    activity_kind: text("activity_kind").notNull().default("activity"),
    attempt: integer("attempt").notNull().default(1),
    status: text("status").notNull().default("scheduled"),
    worker_id: text("worker_id"),
    session_id: text("session_id"),
    child_run_id: text("child_run_id"),
    idempotency_key: text("idempotency_key"),
    scheduled_at: text("scheduled_at").notNull(),
    started_at: text("started_at"),
    completed_at: text("completed_at"),
    duration_ms: integer("duration_ms"),
    input_json: text("input_json").notNull().default("{}"),
    output_json: text("output_json"),
    failure_json: text("failure_json"),
    cost_millicents: integer("cost_millicents").notNull().default(0),
    created_at: text("created_at").notNull(),
    updated_at: text("updated_at").notNull(),
  },
  (t) => [
    index("idx_activities_run_stage").on(t.run_id, t.stage_id, t.attempt, t.scheduled_at),
    index("idx_activities_child").on(t.child_run_id).where(sql`child_run_id IS NOT NULL`),
    index("idx_activities_run_status").on(t.run_id, t.status),
    index("idx_activities_completed").on(t.completed_at),
  ],
);

/** Outcome metrics (views, conversion, a score) observed for a run after it shipped, credited to its arm. */
export const runMetrics = sqliteTable(
  "run_metrics",
  {
    id: text("id").primaryKey(),
    run_id: text("run_id").notNull(),
    factory_id: text("factory_id").notNull(),
    arm_id: text("arm_id").notNull(),
    metric_key: text("metric_key").notNull(),
    value: real("value").notNull(),
    unit: text("unit").notNull(),
    source: text("source").notNull(),
    observed_at: text("observed_at").notNull(),
    lag_hours: real("lag_hours"),
    tags_json: text("tags_json").notNull().default("{}"),
  },
  (t) => [
    index("idx_metrics_run").on(t.run_id, t.metric_key),
    index("idx_metrics_factory").on(t.factory_id, t.metric_key),
  ],
);

/**
 * A file a run produced or was given: a stage's output (`final`) or an operator's upload
 * (`attachment`), stored on local disk or in R2.
 */
export const artifacts = sqliteTable(
  "artifacts",
  {
    id: text("id").primaryKey(),
    run_id: text("run_id").notNull(),
    filename: text("filename").notNull(),
    mime_type: text("mime_type").notNull(),
    backend: text("backend").notNull(),
    storage_key: text("storage_key").notNull(),
    uri: text("uri").notNull(),
    sha256: text("sha256").notNull(),
    bytes: integer("bytes").notNull(),
    retention_class: text("retention_class").notNull().default("final"),
    created_at: text("created_at").notNull(),
  },
  (t) => [index("idx_artifacts_run").on(t.run_id), index("idx_artifacts_place").on(sql.raw(PLACE_SQL))],
);

/** One W3C trace span per completed stage of a run, exportable as OTLP. */
export const runSpans = sqliteTable(
  "run_spans",
  {
    id: text("id").primaryKey(),
    trace_id: text("trace_id").notNull(),
    span_id: text("span_id").notNull(),
    parent_span_id: text("parent_span_id"),
    run_id: text("run_id").notNull(),
    stage_id: text("stage_id").notNull(),
    stage_kind: text("stage_kind").notNull(),
    status: text("status").notNull(),
    worker_id: text("worker_id"),
    session_id: text("session_id"),
    started_at: text("started_at").notNull(),
    ended_at: text("ended_at"),
    duration_ms: integer("duration_ms").notNull().default(0),
    cost_millicents: integer("cost_millicents").notNull().default(0),
    metadata_json: text("metadata_json").notNull().default("{}"),
  },
  (t) => [index("idx_spans_run").on(t.run_id, t.started_at), index("idx_spans_ended").on(t.ended_at)],
);

/** Two results of a factory that a person compares. Which run is on which side was drawn when it was opened. */
export const runComparisons = sqliteTable(
  "run_comparisons",
  {
    id: text("id").primaryKey(),
    factory_id: text("factory_id").notNull(),
    a_run_id: text("a_run_id").notNull(),
    b_run_id: text("b_run_id").notNull(),
    /** How many attempts each run had made by then, which tells whether it has gone on since. Null, in an older comparison, says that it has. */
    a_attempts: integer("a_attempts"),
    b_attempts: integer("b_attempts"),
    /** Null, like the two below, until it has been answered. */
    better: text("better", { enum: ["a", "b", "same"] }),
    reviewer: text("reviewer"),
    answered_at: text("answered_at"),
    created_at: text("created_at").notNull(),
  },
  (t) => [index("idx_comparisons_b").on(t.b_run_id), index("idx_comparisons_factory").on(t.factory_id)],
);

/** What was so each time a run ended. A run that was reopened has a row for each end. Triggers in the DDL reject UPDATE and DELETE. */
export const runClosings = sqliteTable(
  "run_closings",
  {
    id: text("id").primaryKey(),
    run_id: text("run_id").notNull(),
    /** 1 for the first end of the run that was kept. */
    closing: integer("closing").notNull(),
    closed_at: text("closed_at").notNull(),
    status: text("status").notNull(),
    /** Who approved the work of a run that passed, `nobody_yet` where a person is to judge it afterwards. Null for any other. */
    approved_by: text("approved_by", { enum: ["person", "rule", "nobody_yet", "no_review"] }),
    /** The rubric that the run was created with. Null for one from before runs kept that. */
    rubric_id: text("rubric_id"),
    rubric_version: text("rubric_version"),
    pass_mark: real("pass_mark").notNull(),
    /** What one good run makes, and how many of those this one made. Null while its factory does not say. */
    unit_name: text("unit_name"),
    units: integer("units"),
  },
  (t) => [index("idx_run_closings_run").on(t.run_id)],
);

/** One piece of work. Only the run state machine writes `status`. */
export const factoryRuns = sqliteTable(
  "factory_runs",
  {
    id: text("id").primaryKey(),
    factory_id: text("factory_id").notNull(),
    queue_id: text("queue_id").notNull(),
    arm_id: text("arm_id").notNull().default("default"),
    title: text("title").notNull(),
    status: text("status").notNull().default("queued"),
    current_stage: text("current_stage").notNull().default(""),
    priority: text("priority").notNull().default("normal"),
    input_sha256: text("input_sha256").notNull(),
    manifest_json: text("manifest_json").notNull(),
    timeline_ast_json: text("timeline_ast_json"),
    leased_by_worker: text("leased_by_worker"),
    lease_expires_at: text("lease_expires_at"),
    rubric_score: real("rubric_score"),
    blocker_count: integer("blocker_count").default(0),
    human_verdict: text("human_verdict"),
    final_artifact_uri: text("final_artifact_uri"),
    final_artifact_sha256: text("final_artifact_sha256"),
    cost_millicents: integer("cost_millicents").notNull().default(0),
    attempts: integer("attempts").notNull().default(0),
    last_error: text("last_error"),
    created_at: text("created_at").notNull(),
    updated_at: text("updated_at").notNull(),
    published_at: text("published_at"),
    parent_run_id: text("parent_run_id"),
    parent_stage_id: text("parent_stage_id"),
    root_run_id: text("root_run_id"),
    depth: integer("depth").notNull().default(0),
    /** A queued run is not claimed before this; null when it may be at once. */
    not_before: text("not_before"),
    parent_close_policy: text("parent_close_policy"),
    execution_timeout_sec: integer("execution_timeout_sec"),
    /** JSON list of the capabilities a typed workflow's next step needs; null when it asks for none. */
    required_capabilities: text("required_capabilities"),
    /** What the run counts for its arm, from 0 to 1; null while it is no trial of it. */
    arm_reward: real("arm_reward"),
    /** When retention deleted what the run had finished; such a run cannot go on from where it was. */
    history_pruned_at: text("history_pruned_at"),
    /** JSON: who was to answer the run's agents, who did, and why it was somebody else (RunAnswerSchema). Null when it asked none. */
    answered_by_json: text("answered_by_json"),
    /** The arm that the run counts for when a fallback answered in it. Null when that is the one that was chosen, `arm_id`. */
    counted_arm_id: text("counted_arm_id"),
    /** The workspace that the run belongs to, in the words of whoever started it (WorkspaceIdSchema). Null when it belongs to none. It never changes. */
    workspace_id: text("workspace_id"),
  },
  (t) => [
    index("idx_runs_queue_status").on(t.queue_id, t.status),
    index("idx_runs_input_sha").on(t.factory_id, t.input_sha256),
    index("idx_runs_keyset").on(t.created_at, t.id),
    index("idx_runs_fac_status_keyset").on(t.factory_id, t.status, t.created_at, t.id),
    index("idx_runs_stage_keyset").on(t.current_stage, t.created_at, t.id),
    index("idx_runs_lease").on(t.status, t.lease_expires_at),
    index("idx_runs_status_keyset").on(t.status, t.created_at, t.id),
    index("idx_runs_fac_keyset").on(t.factory_id, t.created_at, t.id),
    index("idx_runs_arm").on(t.factory_id, t.arm_id, t.created_at, t.id),
    index("idx_runs_counted_arm").on(t.factory_id, t.counted_arm_id, t.created_at, t.id),
    index("idx_runs_parent").on(t.parent_run_id, t.created_at),
    index("idx_runs_root").on(t.root_run_id, t.depth, t.created_at),
    // The DDL has COLLATE NOCASE here, which a Drizzle baseline migration would have to add.
    index("idx_runs_id_nocase").on(t.id),
    index("idx_runs_claimable").on(t.status, t.not_before),
    index("idx_runs_title").on(t.factory_id, t.title),
    index("idx_runs_workspace").on(t.workspace_id, t.created_at, t.id),
    index("idx_runs_workspace_status").on(t.workspace_id, t.status),
  ],
);

/** What runs made in other systems. Each belongs to one run, and outlives the journal of it. */
export const runExternalRefs = sqliteTable(
  "run_external_refs",
  {
    id: text("id").primaryKey(),
    run_id: text("run_id").notNull(),
    factory_id: text("factory_id").notNull(),
    /** The step that made it. Null when a person did. */
    step_name: text("step_name"),
    system: text("system").notNull(),
    kind: text("kind").notNull(),
    external_id: text("external_id").notNull(),
    url: text("url"),
    published_at: text("published_at").notNull(),
    /** When a rewind set it aside. Null while it stands. */
    superseded_at: text("superseded_at"),
    created_at: text("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("idx_external_refs_identity").on(t.system, t.kind, t.external_id),
    index("idx_external_refs_run").on(t.run_id, t.published_at),
    index("idx_external_refs_factory").on(t.factory_id, t.published_at),
    index("idx_external_refs_system").on(t.system, t.published_at),
  ],
);

export const controlPlaneTables = {
  factoryRuns,
  factoryEvents,
  runEnrichments,
  runActivities,
  workflowJournal,
  approvalGates,
  workflowSignals,
  runMetrics,
  runExternalRefs,
  artifacts,
  runSpans,
  runComparisons,
  runClosings,
};
