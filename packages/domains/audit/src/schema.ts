import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * Tables of the control plane's SQLite database. Property keys equal the column names, so a selected row is the
 * snake_case record the control-plane HTTP API already serves. The columns, defaults and indexes
 * match the hand-written DDL in packages/application/src/control-plane/db/migrations.ts, which
 * drizzle-parity.test.ts checks until Drizzle migrations own this database.
 */

/**
 * An operator alert (an andon cord pull, for example), deduplicated by key within a cooldown.
 */
export const alerts = sqliteTable(
  "alerts",
  {
    id: text("id").primaryKey(),
    dedupe_key: text("dedupe_key").notNull(),
    kind: text("kind").notNull(),
    severity: text("severity").notNull(),
    title: text("title").notNull(),
    detail: text("detail").notNull(),
    from_address: text("from_address").notNull(),
    /** 0 or 1; served as a number. */
    acknowledged: integer("acknowledged").notNull().default(0),
    created_at: text("created_at").notNull(),
  },
  // The DDL orders created_at DESC; the phase B baseline migration must keep that order.
  (t) => [index("idx_alerts_dedupe").on(t.dedupe_key, t.created_at)],
);

/** What operators did. Triggers in the DDL reject UPDATE and DELETE. */
export const auditLog = sqliteTable(
  "audit_log",
  {
    id: text("id").primaryKey(),
    actor: text("actor").notNull(),
    action: text("action").notNull(),
    resource_type: text("resource_type").notNull(),
    resource_id: text("resource_id").notNull(),
    detail_json: text("detail_json").notNull().default("{}"),
    created_at: text("created_at").notNull(),
  },
  (t) => [index("idx_audit_keyset").on(t.created_at, t.id)],
);

export const controlPlaneTables = { auditLog, alerts };
