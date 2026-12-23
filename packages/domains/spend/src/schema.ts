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
  },
  (t) => [index("idx_spend_created").on(t.created_at), index("idx_spend_run").on(t.run_id), index("idx_spend_factory").on(t.factory_id, t.created_at)],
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

export const controlPlaneTables = { spendEntries, stepUsage };
