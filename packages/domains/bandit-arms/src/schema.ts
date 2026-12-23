import { index, integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * Tables of the control plane's SQLite database. Property keys equal the column names. The columns, defaults and indexes
 * match the hand-written DDL in packages/application/src/control-plane/db/migrations.ts, which
 * drizzle-parity.test.ts checks.
 */
export const banditArms = sqliteTable(
  "bandit_arms",
  {
    id: text("id").primaryKey(),
    factory_id: text("factory_id").notNull(),
    slug: text("slug").notNull(),
    status: text("status").notNull().default("active"),
    parent_arm_id: text("parent_arm_id"),
    optimizer: text("optimizer"),
    config_json: text("config_json").notNull(),
    trials: integer("trials").notNull().default(0),
    successes: integer("successes").notNull().default(0),
    reward_sum: real("reward_sum").notNull().default(0),
    total_cost_millicents: integer("total_cost_millicents").notNull().default(0),
    updated_at: text("updated_at").notNull(),
    /** Where a proposed arm came from; null for every other arm. */
    proposal_json: text("proposal_json"),
  },
  (t) => [index("idx_arms_factory").on(t.factory_id, t.status)],
);

export const controlPlaneTables = { banditArms };
