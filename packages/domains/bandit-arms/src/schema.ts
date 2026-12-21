import { table, text, integer, index } from "@tx-agent-kit/runtime/schema";

export const bandit_arms = table(
  "bandit_arms",
  {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  createdAt: integer("created_at").notNull(),
  factoryId: text("factoryId").notNull(),
  slug: text("slug").notNull(),
  name: text("name").notNull(),
  status: text("status").notNull(),
  armVectorJson: text("armVectorJson").notNull(),
  trials: integer("trials").notNull(),
  successes: integer("successes").notNull(),
  rewardSumMilli: integer("rewardSumMilli").notNull(),
  rewardSqSumMilli: integer("rewardSqSumMilli").notNull(),
  totalCostMillicents: integer("totalCostMillicents").notNull(),
  externalMetricsJson: text("externalMetricsJson").notNull(),
  },
  (t) => [index("bandit_arms_tenant").on(t.tenantId, t.createdAt)],
);

export const tenantTables = { bandit_arms };
