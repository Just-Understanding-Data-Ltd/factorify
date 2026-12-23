/** A worker as the control plane lists it: its row, with the load of its last heartbeat read. */
import { Schema } from "effect";
import { WorkerLoadSchema } from "./worker-load";

export const WorkerSchema = Schema.Struct({
  worker_id: Schema.String,
  host_slug: Schema.String,
  name: Schema.String,
  status: Schema.Literals(["online", "draining", "offline"]),
  /** The capabilities it offers, in a JSON list. */
  capabilities_json: Schema.String,
  max_concurrency: Schema.Finite,
  in_flight: Schema.Finite,
  cwnd: Schema.Finite,
  rtt_ewma_ms: Schema.NullOr(Schema.Finite),
  ram_free_gb: Schema.NullOr(Schema.Finite),
  swap_used_mb: Schema.NullOr(Schema.Finite),
  disk_free_gb: Schema.NullOr(Schema.Finite),
  version: Schema.NullOr(Schema.String),
  registered_at: Schema.String,
  last_heartbeat_at: Schema.String,
  /** The typed workflows it runs, as `name@version`, in a JSON list. */
  workflows_json: Schema.String,
  /** Null for one that has said nothing since it started. */
  load: Schema.NullOr(WorkerLoadSchema),
});
export type Worker = typeof WorkerSchema.Type;

/** What a worker said of itself with one heartbeat. */
export const WorkerHeartbeatSchema = Schema.Struct({
  id: Schema.String,
  worker_id: Schema.String,
  in_flight: Schema.Finite,
  cwnd: Schema.Finite,
  ram_free_gb: Schema.NullOr(Schema.Finite),
  swap_used_mb: Schema.NullOr(Schema.Finite),
  disk_free_gb: Schema.NullOr(Schema.Finite),
  recorded_at: Schema.String,
});
export type WorkerHeartbeat = typeof WorkerHeartbeatSchema.Type;
