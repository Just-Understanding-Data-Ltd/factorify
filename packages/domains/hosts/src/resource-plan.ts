/**
 * When a task may start on a worker, decided for each resource and not for each worker queue: the queues
 * that use the GPU share it, those that use the processor share that, and each provider's rate limit is
 * one queue's own. A resource has a limit of tasks at once, which follows the readings of the host.
 */
import type { WorkerQueue } from "./worker-queues";

export interface HostLoad {
  readonly ramFreeGb: number;
  readonly ramTotalGb: number;
  readonly swapUsedMb: number;
  /** Busy share of the processor, 0 to 1. */
  readonly cpuBusy: number;
  /** Busy share of the GPU, 0 to 1; absent on a host that cannot say. */
  readonly gpuBusy?: number | undefined;
  /** Used share of the GPU's own memory, 0 to 1; absent when it shares the host's. */
  readonly gpuMemoryFull?: number | undefined;
  /** Absent when the GPU shares the host's. */
  readonly gpuMemoryTotalGb?: number | undefined;
}

export type MemoryPressure = "healthy" | "warm" | "congested";

/** Free memory a large host should keep. A smaller one keeps the same share of what it has. */
const COMFORTABLE_RAM = { gb: 32, share: 0.25 };
const CRITICAL_RAM = { gb: 18, share: 0.14 };
const OLD_SWAP_MB = 4096;
const CPU_FULL = 0.92;
const CPU_ROOM = 0.75;
const GPU_ROOM = 0.8;
const GPU_MEMORY_FULL = 0.95;
const GPU_MEMORY_ROOM = 0.6;
/** How long a limit that came down does not rise. */
export const BACK_OFF_MS = 60_000;
/** How long others may pass a task that waits. */
export const OVERDUE_AFTER_MS = 5 * 60_000;

const keptFree = ({ gb, share }: typeof COMFORTABLE_RAM, ramTotalGb: number): number => Math.min(gb, ramTotalGb * share);

/** macOS leaves pages in swap long after pressure passes, so swap counts only while free memory is also low. */
export const memoryPressure = ({ ramFreeGb, ramTotalGb, swapUsedMb }: Pick<HostLoad, "ramFreeGb" | "ramTotalGb" | "swapUsedMb">): MemoryPressure => {
  const tight = ramFreeGb < keptFree(COMFORTABLE_RAM, ramTotalGb);
  if (ramFreeGb < keptFree(CRITICAL_RAM, ramTotalGb) || (tight && swapUsedMb > OLD_SWAP_MB)) return "congested";
  return tight ? "warm" : "healthy";
};

/** Queues with the same key share one limit. */
export const resourceKey = ({ name, resource }: WorkerQueue): string => (resource === "provider" ? `provider:${name}` : resource);

export interface ResourceState {
  /** How many tasks its queues may have running in all. */
  readonly limit: number;
  /** The limit does not rise before this time. */
  readonly holdUntilMs: number;
}

const slotsOf = (queues: ReadonlyArray<WorkerQueue>): number => queues.reduce((sum, { slots }) => sum + slots, 0);

/** Start low where a reading decides, and full where only a provider's answer can. `queues` are all that share the resource. */
export const initialResourceState = (queues: ReadonlyArray<WorkerQueue>): ResourceState => {
  const slots = slotsOf(queues);
  const resource = queues[0]?.resource;
  return { limit: resource === "provider" ? slots : Math.min(resource === "gpu" ? 1 : 2, slots), holdUntilMs: 0 };
};

/** The resource's limit after a look at the host. `rateLimited` says that the provider refused work since the last look. */
export const nextResourceState = (
  queues: ReadonlyArray<WorkerQueue>,
  state: ResourceState,
  now: { readonly running: number; readonly load: HostLoad; readonly rateLimited: boolean; readonly atMs: number },
): ResourceState => {
  if (now.atMs < state.holdUntilMs) return state;
  const { load, running } = now;
  const resource = queues[0]?.resource;
  const memory = memoryPressure(load);
  const isFull =
    memory === "congested" ||
    (resource === "general" && load.cpuBusy > CPU_FULL) ||
    (resource === "gpu" && (load.gpuMemoryFull ?? 0) > GPU_MEMORY_FULL) ||
    (resource === "provider" && now.rateLimited);
  if (isFull) return { limit: Math.max(1, Math.floor(state.limit / 2)), holdUntilMs: now.atMs + BACK_OFF_MS };

  const slots = slotsOf(queues);
  // A GPU that cannot be read counts as busy.
  const isBusy = (resource === "general" && load.cpuBusy >= CPU_ROOM) || (resource === "gpu" && (load.gpuBusy ?? 1) >= GPU_ROOM);
  const isRoomy = memory === "healthy" && !isBusy;
  // The GPU's tasks are few and differ a lot, so room there was for others before says nothing about the next.
  if (resource === "gpu") return { ...state, limit: Math.max(1, Math.min(slots, isRoomy ? running + 1 : running)) };
  return isRoomy && running >= state.limit && state.limit < slots ? { ...state, limit: state.limit + 1 } : state;
};

/** A task that waits for one slot in each of these queues. */
export interface WaitingTask {
  readonly queues: ReadonlyArray<WorkerQueue>;
  readonly sinceMs: number;
  /** Its run waits on the control plane: it keeps its turn here, but cannot start before it is claimed. */
  readonly isAway?: boolean | undefined;
}

export interface WorkerNow {
  /** The queue of every slot that is held. */
  readonly running: ReadonlyArray<WorkerQueue>;
  /** The limit of the resource that this queue uses. */
  readonly limitOf: (queue: WorkerQueue) => number;
  /** The last reading; undefined before the first. */
  readonly load: HostLoad | undefined;
  readonly atMs: number;
}

/** Whether the memory that `task` and what is held say they take is there for this queue of the task. */
const fits = (queue: WorkerQueue, task: ReadonlyArray<WorkerQueue>, held: ReadonlyArray<WorkerQueue>, load: HostLoad | undefined): boolean => {
  // An agent that says nothing of memory waits for its provider alone.
  if (load === undefined || (queue.resource === "provider" && queue.memoryGb === undefined)) return true;
  const { gpuMemoryTotalGb } = load;
  const usesGpuMemory = ({ resource }: WorkerQueue) => resource === "gpu" && gpuMemoryTotalGb !== undefined;
  const isOnGpu = usesGpuMemory(queue);
  const capacityGb = isOnGpu ? (gpuMemoryTotalGb ?? 0) * GPU_MEMORY_FULL : load.ramTotalGb - keptFree(COMFORTABLE_RAM, load.ramTotalGb);
  const sharers = [...held, ...task].filter((each) => usesGpuMemory(each) === isOnGpu);
  if (sharers.reduce((sum, { memoryGb = 0 }) => sum + memoryGb, 0) > capacityGb) return false;
  return !isOnGpu || sharers.every(({ memoryGb }) => memoryGb !== undefined) || (load.gpuMemoryFull ?? 0) < GPU_MEMORY_ROOM;
};

const hasSlot = (queue: WorkerQueue, held: ReadonlyArray<WorkerQueue>): boolean => held.filter(({ name }) => name === queue.name).length < queue.slots;

const hasRoom = (queue: WorkerQueue, task: ReadonlyArray<WorkerQueue>, held: ReadonlyArray<WorkerQueue>, { limitOf, load }: WorkerNow): boolean => {
  if (!hasSlot(queue, held)) return false;
  const beside = held.filter((each) => resourceKey(each) === resourceKey(queue)).length;
  return beside === 0 || (beside < limitOf(queue) && fits(queue, task, held, load));
};

/** What a task that needs several is kept first. The GPU comes last: it is the dearest to keep idle. */
const KEEP_ORDER = { provider: 0, general: 1, gpu: 2 };

/**
 * What runs, and what is kept for tasks that have waited too long: one queue after the other, up to the
 * first that has no room yet, which then empties. A queue whose own slots are taken keeps nothing from
 * the others, for the next slot to come free is the task's anyway.
 */
const heldWith = (ahead: ReadonlyArray<WaitingTask>, now: WorkerNow): ReadonlyArray<WorkerQueue> => {
  const held = [...now.running];
  for (const { queues, sinceMs } of ahead) {
    if (now.atMs - sinceMs < OVERDUE_AFTER_MS) continue;
    for (const queue of [...queues].sort((a, b) => KEEP_ORDER[a.resource] - KEEP_ORDER[b.resource])) {
      if (!hasSlot(queue, held)) break;
      const isFree = hasRoom(queue, queues, held, now);
      held.push(queue);
      if (!isFree) break;
    }
  }
  return held;
};

/**
 * Whether a task that needs these queues may start now, while the tasks `ahead` have waited longer. It may
 * when each queue has a slot, and its resource either runs nothing else or has room beside what it runs.
 */
export const mayStart = (queues: ReadonlyArray<WorkerQueue>, now: WorkerNow & { readonly ahead: ReadonlyArray<WaitingTask> }): boolean => {
  const held = heldWith(now.ahead, now);
  return queues.every((queue) => hasRoom(queue, queues, held, now));
};

/** Which of these tasks to start now, if any: the first that may. `waiting` begins with the one that has waited longest. */
export const nextToStart = <T extends WaitingTask>(waiting: ReadonlyArray<T>, now: WorkerNow): T | undefined =>
  waiting.find((task, index) => task.isAway !== true && mayStart(task.queues, { ...now, ahead: waiting.slice(0, index) }));
