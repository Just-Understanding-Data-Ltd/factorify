import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * Tables of the control plane's SQLite database. Property keys equal the column names, so a selected row is the
 * snake_case record the control-plane HTTP API already serves. The columns and defaults match the
 * hand-written DDL in packages/application/src/platform/db/migrations.ts, which
 * drizzle-parity.test.ts checks until Drizzle migrations own this database.
 */

/** A worker: its host, capacity, last reported resources and liveness. */
export const workers = sqliteTable("workers", {
  worker_id: text("worker_id").primaryKey(),
  host_slug: text("host_slug").notNull(),
  name: text("name").notNull(),
  status: text("status", { enum: ["online", "draining", "offline"] })
    .notNull()
    .default("online"),
  /** JSON array of capability names. */
  capabilities_json: text("capabilities_json").notNull(),
  max_concurrency: integer("max_concurrency").notNull().default(2),
  in_flight: integer("in_flight").notNull().default(0),
  cwnd: integer("cwnd").notNull().default(1),
  rtt_ewma_ms: real("rtt_ewma_ms"),
  ram_free_gb: real("ram_free_gb"),
  swap_used_mb: real("swap_used_mb"),
  disk_free_gb: real("disk_free_gb"),
  version: text("version"),
  registered_at: text("registered_at").notNull(),
  last_heartbeat_at: text("last_heartbeat_at").notNull(),
  /** JSON array of the typed workflows it can carry out, each `name@version`. */
  workflows_json: text("workflows_json").notNull().default("[]"),
  /** The last `WorkerLoad` it reported since it started; null for an older worker, which reports none. */
  load_json: text("load_json"),
  /** Which process registered it, by an id that the process made up when it started; null for an older worker, which sends none. */
  instance_id: text("instance_id"),
  /** Set when a drained worker goes offline, so that it comes back draining. Until then, its status says it. */
  drained: integer("drained", { mode: "boolean" }).notNull().default(false),
});

export const controlPlaneTables = { workers };
