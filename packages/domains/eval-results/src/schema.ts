import { table, text, integer, index } from "@tx-agent-kit/runtime/schema";

export const eval_results = table(
  "eval_results",
  {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  createdAt: integer("created_at").notNull(),
  runId: text("runId").notNull(),
  rubricId: text("rubricId").notNull(),
  rubricVersion: text("rubricVersion").notNull(),
  stageId: text("stageId").notNull(),
  artifactSha256: text("artifactSha256").notNull(),
  judgeModel: text("judgeModel").notNull(),
  overallScore: integer("overallScore").notNull(),
  passed: integer("passed", { mode: "boolean" }).notNull(),
  blockerCount: integer("blockerCount").notNull(),
  criteriaScoresJson: text("criteriaScoresJson").notNull(),
  },
  (t) => [index("eval_results_tenant").on(t.tenantId, t.createdAt)],
);

export const tenantTables = { eval_results };
