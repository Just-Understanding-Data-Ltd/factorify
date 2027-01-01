/**
 * Saturation telemetry and watermark-based replenishment planning for queues.
 *
 * Pure rules only (safe in a browser): computes per-queue depth, share of active work, worker resource
 * saturation (GPU vs CPU vs provider queues), and fair round-robin top-up counts so workers do not starve
 * while respecting paused, draining, or Andon-slowed queues.
 */
import { Schema } from "effect";

/** Whether failures that keep coming back slow a queue to one run at a time. `repeatedFailures` is the operator's setting. */
export const isSlowed = ({ consecutive_failures }: { readonly consecutive_failures: number }, repeatedFailures: number): boolean =>
  consecutive_failures >= Math.max(1, repeatedFailures);

export const QueueSaturationRowSchema = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  status: Schema.String,
  running: Schema.Finite,
  queued: Schema.Finite,
  depth: Schema.Finite,
  limit: Schema.Finite,
  maxConcurrency: Schema.Finite,
  /** Percentage of active (running) runs held by this queue, 0 to 100. */
  sharePct: Schema.Finite,
  andonSlowed: Schema.Boolean,
  /** How many more runs are needed to reach the watermark (0 when paused, draining, or Andon-slowed). */
  deficit: Schema.Finite,
  /** Fair round-robin enqueue count after applying any optional batch cap. */
  plannedEnqueue: Schema.Finite,
});
export type QueueSaturationRow = typeof QueueSaturationRowSchema.Type;

export const ResourceSaturationRowSchema = Schema.Struct({
  name: Schema.String,
  resource: Schema.String,
  running: Schema.Finite,
  limit: Schema.Finite,
  slots: Schema.Finite,
  waiting: Schema.Finite,
});
export type ResourceSaturationRow = typeof ResourceSaturationRowSchema.Type;

export const QueueSaturationReportSchema = Schema.Struct({
  watermark: Schema.Finite,
  totalRunning: Schema.Finite,
  totalQueued: Schema.Finite,
  onlineWorkers: Schema.Finite,
  maxGpuBusy: Schema.NullOr(Schema.Finite),
  maxCpuBusy: Schema.NullOr(Schema.Finite),
  minRamFreeGb: Schema.NullOr(Schema.Finite),
  resources: Schema.Array(ResourceSaturationRowSchema),
  queues: Schema.Array(QueueSaturationRowSchema),
});
export type QueueSaturationReport = typeof QueueSaturationReportSchema.Type;

export interface QueueDepthInput {
  readonly id: string;
  readonly kind: string;
  readonly status: string;
  readonly running: number;
  readonly queued: number;
  readonly limit: number;
  readonly max_concurrency: number;
  readonly consecutive_failures: number;
}

export interface WorkerSaturationInput {
  readonly status: string;
  readonly ram_free_gb: number | null;
  readonly load?: {
    readonly cpuBusy: number;
    readonly gpuBusy?: number | undefined;
    readonly queues: ReadonlyArray<{
      readonly name: string;
      readonly resource: string;
      readonly limit: number;
      readonly slots: number;
      readonly running: number;
      readonly waiting: number;
    }>;
  } | null | undefined;
}

export interface ReplenishmentOptions {
  readonly watermark: number;
  readonly repeatedFailures: number;
  readonly targetQueueIds?: ReadonlyArray<string> | undefined;
  readonly maxTotalEnqueue?: number | undefined;
}

/**
 * Computes fair round-robin top-up counts per queue so each eligible active queue keeps
 * `running + queued >= watermark`. Paused, draining, and Andon-slowed queues receive 0.
 */
export const planQueueReplenishment = (
  queues: ReadonlyArray<QueueDepthInput>,
  { watermark, repeatedFailures, targetQueueIds, maxTotalEnqueue }: ReplenishmentOptions,
): ReadonlyMap<string, { readonly deficit: number; readonly plannedEnqueue: number; readonly andonSlowed: boolean }> => {
  const safeWatermark = Math.max(0, Math.floor(watermark));
  const targets = targetQueueIds === undefined ? undefined : new Set(targetQueueIds);
  const deficits = new Map<string, number>();
  const planned = new Map<string, number>();
  const slowed = new Map<string, boolean>();
  const eligibleIds: Array<string> = [];

  for (const queue of queues) {
    const andonSlowed = isSlowed(queue, repeatedFailures);
    slowed.set(queue.id, andonSlowed);
    const inScope = targets === undefined ? queue.kind === "intake" : targets.has(queue.id);
    const eligible = inScope && queue.status === "active" && !andonSlowed;
    const deficit = eligible ? Math.max(0, safeWatermark - (queue.running + queue.queued)) : 0;
    deficits.set(queue.id, deficit);
    planned.set(queue.id, 0);
    if (deficit > 0) eligibleIds.push(queue.id);
  }

  let budget = maxTotalEnqueue === undefined ? Number.POSITIVE_INFINITY : Math.max(0, Math.floor(maxTotalEnqueue));
  while (budget > 0) {
    let progressed = false;
    for (const id of eligibleIds) {
      if (budget <= 0) break;
      const current = planned.get(id) ?? 0;
      const needed = deficits.get(id) ?? 0;
      if (current < needed) {
        planned.set(id, current + 1);
        budget -= 1;
        progressed = true;
      }
    }
    if (!progressed) break;
  }

  const out = new Map<string, { readonly deficit: number; readonly plannedEnqueue: number; readonly andonSlowed: boolean }>();
  for (const queue of queues) {
    out.set(queue.id, {
      deficit: deficits.get(queue.id) ?? 0,
      plannedEnqueue: planned.get(queue.id) ?? 0,
      andonSlowed: slowed.get(queue.id) ?? false,
    });
  }
  return out;
};

const round1 = (value: number): number => Math.round(value * 10) / 10;

/**
 * Summarises host GPU/CPU/RAM utilisation, worker resource queues, and intake queue depths/shares
 * alongside watermark replenishment counts.
 */
export const summarizeQueueSaturation = ({
  queues,
  workers,
  repeatedFailures,
  watermark,
  targetQueueIds,
  maxTotalEnqueue,
}: {
  readonly queues: ReadonlyArray<QueueDepthInput>;
  readonly workers: ReadonlyArray<WorkerSaturationInput>;
  readonly repeatedFailures: number;
  readonly watermark: number;
  readonly targetQueueIds?: ReadonlyArray<string> | undefined;
  readonly maxTotalEnqueue?: number | undefined;
}): QueueSaturationReport => {
  const safeWatermark = Math.max(0, Math.floor(watermark));
  const plan = planQueueReplenishment(queues, { watermark: safeWatermark, repeatedFailures, targetQueueIds, maxTotalEnqueue });
  const totalRunning = queues.reduce((sum, queue) => sum + queue.running, 0);
  const totalQueued = queues.reduce((sum, queue) => sum + queue.queued, 0);

  const online = workers.filter((worker) => worker.status === "online");
  const gpuValues = online.flatMap((worker) => (worker.load?.gpuBusy === undefined ? [] : [worker.load.gpuBusy]));
  const cpuValues = online.flatMap((worker) => (worker.load?.cpuBusy === undefined ? [] : [worker.load.cpuBusy]));
  const ramValues = online.flatMap((worker) => (worker.ram_free_gb === null ? [] : [worker.ram_free_gb]));

  const resourceMap = new Map<string, { name: string; resource: string; running: number; limit: number; slots: number; waiting: number }>();
  for (const worker of online) {
    for (const q of worker.load?.queues ?? []) {
      const key = `${q.resource}:${q.name}`;
      const existing = resourceMap.get(key);
      if (existing) {
        existing.running += q.running;
        existing.limit += q.limit;
        existing.slots += q.slots;
        existing.waiting += q.waiting;
      } else {
        resourceMap.set(key, {
          name: q.name,
          resource: q.resource,
          running: q.running,
          limit: q.limit,
          slots: q.slots,
          waiting: q.waiting,
        });
      }
    }
  }

  return {
    watermark: safeWatermark,
    totalRunning,
    totalQueued,
    onlineWorkers: online.length,
    maxGpuBusy: gpuValues.length === 0 ? null : Math.max(...gpuValues),
    maxCpuBusy: cpuValues.length === 0 ? null : Math.max(...cpuValues),
    minRamFreeGb: ramValues.length === 0 ? null : Math.min(...ramValues),
    resources: [...resourceMap.values()].sort((left, right) => left.name.localeCompare(right.name)),
    queues: queues.map((queue) => {
      const entry = plan.get(queue.id) ?? { deficit: 0, plannedEnqueue: 0, andonSlowed: false };
      return {
        id: queue.id,
        kind: queue.kind,
        status: queue.status,
        running: queue.running,
        queued: queue.queued,
        depth: queue.running + queue.queued,
        limit: queue.limit,
        maxConcurrency: queue.max_concurrency,
        sharePct: totalRunning > 0 ? round1((queue.running / totalRunning) * 100) : 0,
        andonSlowed: entry.andonSlowed,
        deficit: entry.deficit,
        plannedEnqueue: entry.plannedEnqueue,
      };
    }),
  };
};
