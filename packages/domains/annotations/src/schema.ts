import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * Tables of the control plane's SQLite database. Property keys equal the column names. The columns match the hand-written
 * DDL in packages/application/src/platform/db/migrations.ts, which drizzle-parity.test.ts
 * checks until Drizzle migrations own this database.
 */

/** What people said about runs, of every factory. The DDL sorts the indexes newest first. */
export const annotations = sqliteTable(
  "annotations",
  {
    id: text("id").primaryKey(),
    run_id: text("run_id").notNull(),
    factory_id: text("factory_id").notNull(),
    /** `note` says something without judging the run; the last three say how it did beside another one. */
    verdict: text("verdict", { enum: ["good", "bad", "rewind", "note", "better", "worse", "same"] }).notNull(),
    reviewer: text("reviewer").notNull(),
    note: text("note"),
    tags_json: text("tags_json").notNull().default("[]"),
    /** Whether the judge had passed the run. */
    ai_passed: integer("ai_passed"),
    created_at: text("created_at").notNull(),
    /** The review it was given at; null outside one. */
    review: text("review"),
    /** What the review page asked for besides: a JSON object whose fields differ by page. */
    data_json: text("data_json").notNull().default("{}"),
    /** The comparison it was given in; null outside one. */
    comparison_id: text("comparison_id"),
    /** The pictures and films that were attached to it: a JSON list of ReviewAttachment. */
    attachments_json: text("attachments_json").notNull().default("[]"),
  },
  (t) => [
    index("idx_annotations_run").on(t.run_id, t.created_at),
    index("idx_annotations_factory").on(t.factory_id, t.created_at),
    index("idx_annotations_created").on(t.created_at, t.id),
  ],
);

/** How a factory's work is reviewed, as ReviewSettings JSON. */
export const reviewSettings = sqliteTable("annotation_views", {
  factory_id: text("factory_id").primaryKey(),
  /** The live settings. */
  config_json: text("config_json").notNull(),
  updated_at: text("updated_at").notNull(),
  /** What the factory's vertical last supplied; Reset goes back to it. */
  plugin_config_json: text("plugin_config_json"),
});

export const controlPlaneTables = { annotations, reviewSettings };
