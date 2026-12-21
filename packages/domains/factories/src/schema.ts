import { table, text, integer, index } from "@tx-agent-kit/runtime/schema";

export const factories = table(
  "factories",
  {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  createdAt: integer("created_at").notNull(),
  slug: text("slug").notNull(),
  name: text("name").notNull(),
  version: text("version").notNull(),
  outputType: text("outputType").notNull(),
  status: text("status").notNull(),
  stagesJson: text("stagesJson").notNull(),
  armSpaceJson: text("armSpaceJson").notNull(),
  banditPolicyJson: text("banditPolicyJson").notNull(),
  defaultRubricIdsJson: text("defaultRubricIdsJson").notNull(),
  },
  (t) => [index("factories_tenant").on(t.tenantId, t.createdAt)],
);

export const tenantTables = { factories };
