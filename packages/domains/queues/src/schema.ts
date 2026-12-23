import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * Tables of the control plane's SQLite database. Property keys equal the column names. The columns, defaults and indexes
 * match the hand-written DDL in packages/application/src/platform/db/migrations.ts, which
 * drizzle-parity.test.ts checks.
 */
export const queues = sqliteTable("queues", {
  id: text("id").primaryKey(),
  kind: text("kind", { enum: ["intake", "resource"] }).notNull().default("intake"),
  status: text("status").notNull().default("active"),
  priority_policy: text("priority_policy").notNull().default("weighted-priority"),
  min_concurrency: integer("min_concurrency").notNull().default(1),
  max_concurrency: integer("max_concurrency").notNull().default(3),
  cwnd: integer("cwnd").notNull().default(1),
  ssthresh: integer("ssthresh").notNull().default(3),
  rtt_ewma_ms: real("rtt_ewma_ms"),
  consecutive_failures: integer("consecutive_failures").notNull().default(0),
  last_failure_sig: text("last_failure_sig"),
  updated_at: text("updated_at").notNull(),
  spend_cap_millicents: integer("spend_cap_millicents"),
  healthy_streak: integer("healthy_streak").notNull().default(0),
  shrunk_at: text("shrunk_at"),
  last_signal: text("last_signal"),
});

export const controlPlaneTables = { queues };
