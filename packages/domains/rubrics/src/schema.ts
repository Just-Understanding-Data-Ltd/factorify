import { table, text, integer, index } from "@tx-agent-kit/runtime/schema";

export const rubrics = table(
  "rubrics",
  {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  createdAt: integer("created_at").notNull(),
  slug: text("slug").notNull(),
  name: text("name").notNull(),
  version: text("version").notNull(),
  sha256: text("sha256").notNull(),
  appliesToOutputTypesJson: text("appliesToOutputTypesJson").notNull(),
  passThreshold: integer("passThreshold").notNull(),
  samples: integer("samples").notNull(),
  criteriaJson: text("criteriaJson").notNull(),
  },
  (t) => [index("rubrics_tenant").on(t.tenantId, t.createdAt)],
);

export const tenantTables = { rubrics };
