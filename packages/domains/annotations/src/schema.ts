import { table, text, integer, index } from "@tx-agent-kit/runtime/schema";

export const annotations = table(
  "annotations",
  {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  createdAt: integer("created_at").notNull(),
  runId: text("runId").notNull(),
  rubricId: text("rubricId").notNull(),
  artifactSha256: text("artifactSha256").notNull(),
  verdict: text("verdict").notNull(),
  annotatorEmail: text("annotatorEmail").notNull(),
  criteriaOverridesJson: text("criteriaOverridesJson").notNull(),
  notes: text("notes").notNull(),
  timestampSec: integer("timestampSec").notNull(),
  },
  (t) => [index("annotations_tenant").on(t.tenantId, t.createdAt)],
);

export const tenantTables = { annotations };
