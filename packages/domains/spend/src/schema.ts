import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * Tables of the control plane's SQLite database. Property keys equal the column names. The columns, defaults and indexes
 * match the hand-written DDL in packages/application/src/platform/db/migrations.ts, which
 * drizzle-parity.test.ts checks.
 */
export const spendEntries = sqliteTable(
  "spend_entries",
  {
    id: text("id").primaryKey(),
    run_id: text("run_id"),
    queue_id: text("queue_id"),
    factory_id: text("factory_id"),
    provider_id: text("provider_id").notNull(),
    cost_kind: text("cost_kind").notNull(),
    millicents: integer("millicents").notNull(),
    units_json: text("units_json").notNull().default("{}"),
    created_at: text("created_at").notNull(),
    /** The workspace of its run, kept here so that what a workspace paid in a month is found without reading its runs. Null: none. */
    workspace_id: text("workspace_id"),
  },
  (t) => [
    index("idx_spend_created").on(t.created_at),
    index("idx_spend_run").on(t.run_id),
    index("idx_spend_factory").on(t.factory_id, t.created_at),
    // With all that the sum of a month reads, so that it is added up from the index alone: it is asked at every claim and every step.
    index("idx_spend_workspace").on(t.workspace_id, t.cost_kind, t.created_at, t.millicents),
  ],
);

/**
 * What each answer of an agent used, whoever paid, and each program that was to buy something and did not say what it
 * paid. It is no cash: no cap, no run's cost and no arm's counts it. A row is never changed, and outlives the journal of
 * its run.
 */
export const stepUsage = sqliteTable(
  "step_usage",
  {
    id: text("id").primaryKey(),
    run_id: text("run_id").notNull(),
    attempt: integer("attempt").notNull(),
    step: text("step").notNull(),
    factory_id: text("factory_id").notNull(),
    queue_id: text("queue_id").notNull(),
    provider_id: text("provider_id").notNull(),
    model: text("model"),
    auth_mode: text("auth_mode", { enum: ["api_key", "oauth", "none", "unknown"] }).notNull(),
    /** False when it failed or was cut short, and so may not have come to name its price. */
    ok: integer("ok", { mode: "boolean" }).notNull(),
    /** Null when the provider named no price, which does not make it free. */
    list_price_millicents: integer("list_price_millicents"),
    input_tokens: integer("input_tokens"),
    cache_read_tokens: integer("cache_read_tokens"),
    cache_write_tokens: integer("cache_write_tokens"),
    output_tokens: integer("output_tokens"),
    duration_ms: integer("duration_ms").notNull(),
    created_at: text("created_at").notNull(),
  },
  (t) => [index("idx_step_usage_run").on(t.run_id), index("idx_step_usage_created").on(t.created_at)],
);

/**
 * What a workspace may spend and run at once. A workspace without a row has no limit, and a column that is null sets
 * none. Caps are whole millicents, as everything that is counted against them.
 */
export const workspaceBudgets = sqliteTable("workspace_budgets", {
  workspace_id: text("workspace_id").primaryKey(),
  /** What a run and the runs that it started may cost together. */
  per_run_cap_millicents: integer("per_run_cap_millicents"),
  /** What all runs of the workspace may cost in one calendar month of UTC. */
  monthly_cap_millicents: integer("monthly_cap_millicents"),
  /** How many of its runs may be running at once. */
  max_concurrent_runs: integer("max_concurrent_runs"),
  created_at: text("created_at").notNull(),
  updated_at: text("updated_at").notNull(),
});

export const controlPlaneTables = { spendEntries, stepUsage, workspaceBudgets };
