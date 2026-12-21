import { table, text, integer, index } from "@tx-agent-kit/runtime/schema";

export const spend = table(
  "spend",
  {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  createdAt: integer("created_at").notNull(),
  runId: text("runId").notNull(),
  queueId: text("queueId").notNull(),
  factoryId: text("factoryId").notNull(),
  stageId: text("stageId").notNull(),
  armId: text("armId").notNull(),
  providerId: text("providerId").notNull(),
  costKind: text("costKind").notNull(),
  model: text("model").notNull(),
  units: integer("units").notNull(),
  unit: text("unit").notNull(),
  costMillicents: integer("costMillicents").notNull(),
  cached: integer("cached", { mode: "boolean" }).notNull(),
  note: text("note").notNull(),
  },
  (t) => [index("spend_tenant").on(t.tenantId, t.createdAt)],
);

export const tenantTables = { spend };
