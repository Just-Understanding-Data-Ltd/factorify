import { sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * Tables of the control plane's SQLite database (node:sqlite on the server), not the edge
 * D1/Postgres databases. Property keys equal the column names. The columns match the hand-written
 * DDL in packages/application/src/control-plane/db/migrations.ts, which drizzle-parity.test.ts
 * checks until Drizzle migrations own this database.
 */

/** The layout of a factory's annotation screen, as AnnotationViewConfig JSON. */
export const annotationViews = sqliteTable("annotation_views", {
  factory_id: text("factory_id").primaryKey(),
  /** The live layout. */
  config_json: text("config_json").notNull(),
  updated_at: text("updated_at").notNull(),
  /** The layout the factory's vertical last supplied; Reset restores it. Added by ensureColumns. */
  plugin_config_json: text("plugin_config_json"),
});

export const controlPlaneTables = { annotationViews };
