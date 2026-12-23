import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * Tables of the control plane's SQLite database. Property keys equal the column names. The columns, defaults and indexes
 * match the hand-written DDL in packages/application/src/control-plane/db/migrations.ts, which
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
  (t) => [index("idx_spend_created").on(t.created_at)],
);

export const controlPlaneTables = { spendEntries };
