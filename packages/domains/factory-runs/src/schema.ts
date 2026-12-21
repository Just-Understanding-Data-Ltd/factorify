import { table, text, integer, index } from "@tx-agent-kit/runtime/schema";

export const factory_runs = table(
  "factory_runs",
  {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  createdAt: integer("created_at").notNull(),
  slug: text("slug").notNull(),
  factoryId: text("factoryId").notNull(),
  queueId: text("queueId").notNull(),
  armId: text("armId").notNull(),
  status: text("status").notNull(),
  currentStage: text("currentStage").notNull(),
  outputType: text("outputType").notNull(),
  artifactUri: text("artifactUri").notNull(),
  artifactSha256: text("artifactSha256").notNull(),
  manifestJson: text("manifestJson").notNull(),
  stageStateJson: text("stageStateJson").notNull(),
  score0to100: integer("score0to100").notNull(),
  costMillicents: integer("costMillicents").notNull(),
  durationMs: integer("durationMs").notNull(),
  errorMessage: text("errorMessage").notNull(),
  },
  (t) => [index("factory_runs_tenant").on(t.tenantId, t.createdAt)],
);

export const tenantTables = { factory_runs };
