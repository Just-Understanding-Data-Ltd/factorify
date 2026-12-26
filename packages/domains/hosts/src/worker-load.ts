/** What a worker says of its queues, its machine and its workflows with every heartbeat, as it is sent, stored and shown. */
import { Schema } from "effect";
import { WORKER_RESOURCES } from "./worker-queues";

const WorkerQueueLoadSchema = Schema.Struct({
  name: Schema.String,
  resource: Schema.Literals(WORKER_RESOURCES),
  /** How many of its tasks may run now beside what else runs on the resource, on the GPU also that of the machine's other workers. It can be less than `running` for a while. */
  limit: Schema.Finite,
  /** The most that may ever run at once. */
  slots: Schema.Finite,
  running: Schema.Finite,
  /** Steps of runs that this worker holds. Runs that wait for room on the control plane are not counted. */
  waiting: Schema.Finite,
});
export type WorkerQueueLoad = typeof WorkerQueueLoadSchema.Type;

export const WorkerLoadSchema = Schema.Struct({
  queues: Schema.Array(WorkerQueueLoadSchema),
  /** Busy share of the processor, 0 to 1. */
  cpuBusy: Schema.Finite,
  /** Busy share of the GPU, 0 to 1; absent when it cannot be read. */
  gpuBusy: Schema.optional(Schema.Finite),
  /** Used share of the GPU's own memory, 0 to 1; absent when it shares the host's or cannot be read. */
  gpuMemoryFull: Schema.optional(Schema.Finite),
  gpuMemoryTotalGb: Schema.optional(Schema.Finite),
  /** How large the disk is whose free space the heartbeat gives; absent when it cannot be read. */
  diskTotalGb: Schema.optional(Schema.Finite),
  /** The workflows that it has and cannot carry out now, each as `name@version` with why: its layer could not be built. It tries that again. */
  unready: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});
export type WorkerLoad = typeof WorkerLoadSchema.Type;
