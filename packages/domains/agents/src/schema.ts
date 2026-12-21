import { table, text, integer, index } from "@tx-agent-kit/runtime/schema";

export const agents = table(
  "agents",
  {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  createdAt: integer("created_at").notNull(),
  slug: text("slug").notNull(),
  name: text("name").notNull(),
  protocol: text("protocol").notNull(),
  accountEmail: text("accountEmail").notNull(),
  hostSlug: text("hostSlug").notNull(),
  defaultModel: text("defaultModel").notNull(),
  fallbackSlugsJson: text("fallbackSlugsJson").notNull(),
  status: text("status").notNull(),
  fiveHourRemainingPct: integer("fiveHourRemainingPct").notNull(),
  weeklyRemainingPct: integer("weeklyRemainingPct").notNull(),
  reserveFloorPct: integer("reserveFloorPct").notNull(),
  resetsAt: text("resetsAt").notNull(),
  },
  (t) => [index("agents_tenant").on(t.tenantId, t.createdAt)],
);

export const tenantTables = { agents };
