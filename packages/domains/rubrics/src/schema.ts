import { index, integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * Tables of the control plane's SQLite database. Property keys equal the column names. The columns, defaults and indexes
 * match the hand-written DDL in packages/application/src/control-plane/db/migrations.ts, which
 * drizzle-parity.test.ts checks.
 */
export const rubrics = sqliteTable("rubrics", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  version: text("version").notNull(),
  pass_threshold: real("pass_threshold").notNull().default(85),
  criteria_json: text("criteria_json").notNull(),
  updated_at: text("updated_at").notNull(),
});

export const evalResults = sqliteTable(
  "eval_results",
  {
    id: text("id").primaryKey(),
    run_id: text("run_id").notNull(),
    rubric_id: text("rubric_id").notNull(),
    rubric_version: text("rubric_version").notNull(),
    overall_score: real("overall_score").notNull(),
    /** 0 or 1. */
    passed: integer("passed").notNull(),
    blocker_ids_json: text("blocker_ids_json").notNull().default("[]"),
    criteria_json: text("criteria_json").notNull().default("[]"),
    judge_model: text("judge_model").notNull(),
    artifact_sha256: text("artifact_sha256"),
    created_at: text("created_at").notNull(),
  },
  (t) => [index("idx_evals_run").on(t.run_id, t.created_at)],
);

export const controlPlaneTables = { rubrics, evalResults };
