import { index, integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * Tables of the control plane's SQLite database. Property keys equal the column names, so a selected row is the
 * snake_case record the control-plane HTTP API already serves. The columns, defaults and indexes
 * match the hand-written DDL in packages/application/src/platform/db/migrations.ts, which
 * drizzle-parity.test.ts checks until Drizzle migrations own this database. The DDL sorts
 * recorded_at DESC in both heartbeat indexes; SQLite scans an index in either direction, so these
 * declarations list the columns only, and a Drizzle baseline migration would have to add the direction.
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
});

/** The heartbeats that older versions kept. Nothing writes, reads or prunes them any more, so the table goes with the next change of the tables. */
export const workerHeartbeats = sqliteTable(
  "worker_heartbeats",
  {
    id: text("id").primaryKey(),
    worker_id: text("worker_id").notNull(),
    in_flight: integer("in_flight").notNull(),
    cwnd: integer("cwnd").notNull(),
    ram_free_gb: real("ram_free_gb"),
    swap_used_mb: real("swap_used_mb"),
    disk_free_gb: real("disk_free_gb"),
    recorded_at: text("recorded_at").notNull(),
  },
  (t) => [index("idx_worker_hb").on(t.worker_id, t.recorded_at), index("idx_hb_recorded").on(t.recorded_at)],
);

export const controlPlaneTables = { workers, workerHeartbeats };
