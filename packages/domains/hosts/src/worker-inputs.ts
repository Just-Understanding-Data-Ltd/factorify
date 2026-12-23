/** What a worker says of itself: when it registers, and with every heartbeat. */
import { Schema } from "effect";
import { WorkerLoadSchema } from "./worker-load";

/**
 * An id that a worker's process makes up when it starts. While that process is there, another one
 * with the same worker id is refused; without it nothing is refused, as for an operator.
 */
export const WorkerInstanceId = Schema.optional(Schema.String);

export const WorkerRegisterInputSchema = Schema.Struct({
  workerId: Schema.String,
  hostSlug: Schema.String,
  name: Schema.String,
  capabilities: Schema.Array(Schema.String),
  maxConcurrency: Schema.optional(Schema.Finite),
  version: Schema.optional(Schema.String),
  /** The typed workflows it can carry out, each `name@version`. It is given no run of any other workflow. */
  workflows: Schema.optional(Schema.Array(Schema.String)),
  /** True from a worker that was already running and only changed what it offers: if it was drained, it stays drained. */
  refresh: Schema.optional(Schema.Boolean),
  instanceId: WorkerInstanceId,
});
export type WorkerRegisterInput = typeof WorkerRegisterInputSchema.Type;

/** An omitted measurement keeps the last one reported. */
export const WorkerHeartbeatInputSchema = Schema.Struct({
  inFlight: Schema.Finite,
  cwnd: Schema.optional(Schema.Finite),
  ramFreeGb: Schema.optional(Schema.Finite),
  swapUsedMb: Schema.optional(Schema.Finite),
  diskFreeGb: Schema.optional(Schema.Finite),
  /** Its worker queues, and how busy its processor and GPU are; absent from an older worker. */
  load: Schema.optional(WorkerLoadSchema),
  instanceId: WorkerInstanceId,
});
export type WorkerHeartbeatInput = typeof WorkerHeartbeatInputSchema.Type;
