import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * Tables of the control plane's SQLite database (node:sqlite on the server), not the edge
 * D1/Postgres databases. Property keys equal the column names, so a selected row is the
 * snake_case record the control-plane HTTP API already serves. The columns, defaults and indexes
 * match the hand-written DDL in packages/application/src/control-plane/db/migrations.ts, which
 * drizzle-parity.test.ts checks until Drizzle migrations own this database.
 */

/**
 * An operator alert (an andon cord pull, for example), deduplicated by key within a cooldown.
 * `audit` owns it as the design doc's default until the maintainer decides its owner
 * (docs/design/control-plane-on-drizzle.md, question 7: audit, queues or an operations domain).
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

export const controlPlaneTables = { alerts };
