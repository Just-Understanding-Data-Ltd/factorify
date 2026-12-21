import { table, text, integer, index } from "@tx-agent-kit/runtime/schema";

export const hosts = table(
  "hosts",
  {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  createdAt: integer("created_at").notNull(),
  slug: text("slug").notNull(),
  name: text("name").notNull(),
  sshTarget: text("sshTarget").notNull(),
  status: text("status").notNull(),
  capabilitiesJson: text("capabilitiesJson").notNull(),
  gpuCores: integer("gpuCores").notNull(),
  ramGb: integer("ramGb").notNull(),
  diskFreeGb: integer("diskFreeGb").notNull(),
  maxHeavySlots: integer("maxHeavySlots").notNull(),
  maxRenderSlots: integer("maxRenderSlots").notNull(),
  currentCwnd: integer("currentCwnd").notNull(),
  lastHeartbeatAt: text("lastHeartbeatAt").notNull(),
  },
  (t) => [index("hosts_tenant").on(t.tenantId, t.createdAt)],
);

export const tenantTables = { hosts };
