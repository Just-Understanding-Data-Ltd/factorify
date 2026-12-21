import { table, text, integer, index } from "@tx-agent-kit/runtime/schema";

export const queues = table(
  "queues",
  {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  createdAt: integer("created_at").notNull(),
  slug: text("slug").notNull(),
  name: text("name").notNull(),
  kind: text("kind").notNull(),
  status: text("status").notNull(),
  priorityPolicy: text("priorityPolicy").notNull(),
  minConcurrency: integer("minConcurrency").notNull(),
  maxConcurrency: integer("maxConcurrency").notNull(),
  currentCwnd: integer("currentCwnd").notNull(),
  ssthresh: integer("ssthresh").notNull(),
  rttMinMs: integer("rttMinMs").notNull(),
  rttEwmaMs: integer("rttEwmaMs").notNull(),
  lastSignal: text("lastSignal").notNull(),
  configJson: text("configJson").notNull(),
  },
  (t) => [index("queues_tenant").on(t.tenantId, t.createdAt)],
);

export const tenantTables = { queues };
