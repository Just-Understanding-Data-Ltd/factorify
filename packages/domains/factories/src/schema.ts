import { sql } from "drizzle-orm";
import { index, integer, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

/**
 * Tables of the control plane's SQLite database. Property keys equal the column names, so a selected row is the
 * snake_case record the control-plane HTTP API already serves. The columns, defaults and indexes
 * match the hand-written DDL in packages/application/src/platform/db/migrations.ts, which
 * drizzle-parity.test.ts checks until Drizzle migrations own this database.
 */
export const workflowSchedules = sqliteTable(
  "workflow_schedules",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    factory_id: text("factory_id").notNull(),
    queue_id: text("queue_id").notNull().default("default"),
    arm_id: text("arm_id").notNull().default("default"),
    cron_expr: text("cron_expr").notNull(),
    timezone: text("timezone").notNull().default("UTC"),
    status: text("status", { enum: ["active", "paused"] }).notNull().default("active"),
    overlap_policy: text("overlap_policy", { enum: ["skip", "allow", "buffer_one", "cancel_other"] })
      .notNull()
      .default("skip"),
    batch_size: integer("batch_size").notNull().default(1),
    priority: text("priority", { enum: ["high", "normal", "low"] }).notNull().default("normal"),
    payload_json: text("payload_json").notNull().default("{}"),
    next_run_at: text("next_run_at").notNull(),
    last_run_at: text("last_run_at"),
    last_run_id: text("last_run_id"),
    total_runs: integer("total_runs").notNull().default(0),
    skipped_runs: integer("skipped_runs").notNull().default(0),
    buffered_pending: integer("buffered_pending").notNull().default(0),
    last_error: text("last_error"),
    created_at: text("created_at").notNull(),
    updated_at: text("updated_at").notNull(),
    /** The workspace that its runs belong to. Null when they belong to none. */
    workspace_id: text("workspace_id"),
  },
  (t) => [index("idx_workflow_schedules_due").on(t.status, t.next_run_at)],
);

/** Signed inbound webhook triggers: each turns a verified outside delivery into a run of one factory. */
export const webhookTriggers = sqliteTable("webhook_triggers", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  factory_id: text("factory_id").notNull(),
  queue_id: text("queue_id").notNull().default("default"),
  arm_id: text("arm_id").notNull().default("auto"),
  encrypted_secret: text("encrypted_secret").notNull(),
  secret_hint: text("secret_hint").notNull(),
  signature_header: text("signature_header").notNull().default("x-factorify-signature"),
  idempotency_header: text("idempotency_header").notNull().default("x-delivery-id"),
  filter_rules_json: text("filter_rules_json").notNull().default("[]"),
  payload_map_json: text("payload_map_json").notNull().default("[]"),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  total_deliveries: integer("total_deliveries").notNull().default(0),
  matched_deliveries: integer("matched_deliveries").notNull().default(0),
  last_delivery_at: text("last_delivery_at"),
  created_at: text("created_at").notNull(),
  updated_at: text("updated_at").notNull(),
  /** The workspace that its runs belong to. Null when they belong to none. */
  workspace_id: text("workspace_id"),
});

/** One row per accepted delivery key of a trigger, so a replayed delivery is recognised. */
export const webhookDeliveries = sqliteTable(
  "webhook_deliveries",
  {
    id: text("id").primaryKey(),
    trigger_id: text("trigger_id").notNull(),
    delivery_key: text("delivery_key").notNull(),
    status: text("status", { enum: ["enqueued", "filtered"] }).notNull(),
    enqueued_run_id: text("enqueued_run_id"),
    detail: text("detail").notNull().default(""),
    created_at: text("created_at").notNull(),
    /** The hash of the text its signature covers, which counts once; null for an operator's test. */
    signed_sha256: text("signed_sha256"),
  },
  (t) => [
    uniqueIndex("idx_webhook_deliveries_dedupe").on(t.trigger_id, t.delivery_key),
    index("idx_webhook_deliveries_signed").on(t.trigger_id, t.signed_sha256),
  ],
);

/** A named set of frozen past runs of one factory, replayed offline against bandit arms. */
export const benchmarkSuites = sqliteTable("benchmark_suites", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  factory_id: text("factory_id").notNull(),
  description: text("description").notNull().default(""),
  baseline_arm_id: text("baseline_arm_id"),
  created_at: text("created_at").notNull(),
  updated_at: text("updated_at").notNull(),
});

/** One frozen run of a suite: its input, verdict and score when it was added. */
export const benchmarkCases = sqliteTable(
  "benchmark_cases",
  {
    id: text("id").primaryKey(),
    suite_id: text("suite_id").notNull(),
    source_run_id: text("source_run_id").notNull(),
    title: text("title").notNull(),
    input_payload_json: text("input_payload_json").notNull(),
    input_sha256: text("input_sha256").notNull(),
    expected_verdict: text("expected_verdict"),
    baseline_score: real("baseline_score"),
    created_at: text("created_at").notNull(),
  },
  (t) => [uniqueIndex("idx_benchmark_cases_unique_run").on(t.suite_id, t.source_run_id)],
);

/** One replay of a suite: the arms compared and the comparison matrix it produced. */
export const benchmarkRuns = sqliteTable(
  "benchmark_runs",
  {
    id: text("id").primaryKey(),
    suite_id: text("suite_id").notNull(),
    status: text("status").notNull(),
    arm_ids_json: text("arm_ids_json").notNull(),
    results_json: text("results_json").notNull(),
    winner_arm_id: text("winner_arm_id"),
    started_at: text("started_at").notNull(),
    completed_at: text("completed_at").notNull(),
  },
  // The live index orders started_at DESC; the Drizzle baseline migration must declare that too.
  (t) => [index("idx_benchmark_runs_suite").on(t.suite_id, t.started_at)],
);

/** The layout an operator chose for a factory's workflow detail page, as WorkflowDetailViewConfig JSON. */
export const workflowViews = sqliteTable("workflow_views", {
  factory_id: text("factory_id").primaryKey(),
  config_json: text("config_json").notNull(),
  updated_at: text("updated_at").notNull(),
});

export const factories = sqliteTable("factories", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  version: text("version").notNull(),
  output_type: text("output_type").notNull(),
  default_rubric_id: text("default_rubric_id").notNull(),
  approval_mode: text("approval_mode").notNull().default("needs_human_approve"),
  auto_approve_min_score: real("auto_approve_min_score").default(88),
  /** Who a person wants to approve its work, over what the vertical says; null while they chose nothing. */
  chosen_approval_mode: text("chosen_approval_mode"),
  chosen_auto_approve_min_score: real("chosen_auto_approve_min_score"),
  plugin_id: text("plugin_id").notNull().default("core"),
  updated_at: text("updated_at").notNull(),
  /** What its workflow says of its runs and arms, as WorkflowSchemas JSON. "[]" until a vertical was loaded that says it. */
  payload_schema_json: text("payload_schema_json").notNull().default("[]"),
  /** Its runs' workflow; both null for a factory whose vertical has yet to be loaded with one. */
  workflow_name: text("workflow_name"),
  workflow_version: integer("workflow_version"),
  /** The workflow's named agents, as JSON. */
  agents_json: text("agents_json").notNull().default("[]"),
  reward_json: text("reward_json"),
  improve_json: text("improve_json"),
  /** What one good run makes, as its vertical calls it; null while it does not say. */
  unit_name: text("unit_name"),
  /** The agent that watches it, as SupervisorSettings JSON; null for a factory that nobody watches. */
  supervisor_json: text("supervisor_json"),
});

/** Each time that a factory was stopped: none of its queued runs starts from then until it is started again. */
export const factoryStops = sqliteTable(
  "factory_stops",
  {
    id: text("id").primaryKey(),
    factory_id: text("factory_id").notNull(),
    /** Why, in words for a person. */
    reason: text("reason").notNull(),
    stopped_by: text("stopped_by", { enum: ["operator", "supervisor"] }).notNull(),
    /** The supervisor's run that stopped it last; null for a person's. */
    stopped_by_run: text("stopped_by_run"),
    stopped_at: text("stopped_at").notNull(),
    started_by: text("started_by", { enum: ["operator", "supervisor"] }),
    started_at: text("started_at"),
    /** What was changed in its code while it was stopped, in words for a person, one change below the other. */
    changed: text("changed"),
    /** The run that is made again since the last of these changes, to show that it holds. */
    trial_run_id: text("trial_run_id"),
  },
  (t) => [
    uniqueIndex("idx_factory_stops_open").on(t.factory_id).where(sql`started_at IS NULL`),
    index("idx_factory_stops_factory").on(t.factory_id, t.stopped_at),
  ],
);

/** How the supervisor of a factory stands. What it is told to look for is in `factories.supervisor_json`. */
export const supervisors = sqliteTable("supervisors", {
  factory_id: text("factory_id").primaryKey(),
  /** False while a person keeps it away. */
  is_on: integer("is_on", { mode: "boolean" }).notNull().default(true),
  /** Since when it looks after the factory, which its first news begin with. */
  first_seen_at: text("first_seen_at").notNull(),
  /** When it is started next, unless it is at work then. */
  next_look_at: text("next_look_at").notNull(),
  /** Its launch that is under way, or whose end has yet to be dealt with. */
  launch_id: text("launch_id"),
  /** Why it was not started when it was last due; null when it was. */
  not_started: text("not_started"),
  updated_at: text("updated_at").notNull(),
});

export const controlPlaneTables = {
  factories,
  workflowSchedules,
  webhookTriggers,
  webhookDeliveries,
  benchmarkSuites,
  benchmarkCases,
  benchmarkRuns,
  workflowViews,
  factoryStops,
  supervisors,
};
