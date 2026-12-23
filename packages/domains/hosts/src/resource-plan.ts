/**
 * When a task may start on a worker, decided for each resource and not for each worker queue: the queues
 * that use the GPU share it, those that use the processor share that, and each provider's rate limit is
 * one queue's own. A resource has a limit of tasks at once, which follows the readings of the host.
 *
 * The workers of one machine share its GPU and its memory, so what the others run and wait for counts too,
 * as queues made by `othersQueue`. A GPU queue that several of them have, by the same name, is one queue.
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
/** How long a task on the GPU has to run before a reading shows what it does. */
export const SHOWN_AFTER_MS = 10_000;

const keptFree = ({ gb, share }: typeof COMFORTABLE_RAM, ramTotalGb: number): number => Math.min(gb, ramTotalGb * share);

/** macOS leaves pages in swap long after pressure passes, so swap counts only while free memory is also low. */
export const memoryPressure = ({ ramFreeGb, ramTotalGb, swapUsedMb }: Pick<HostLoad, "ramFreeGb" | "ramTotalGb" | "swapUsedMb">): MemoryPressure => {
  const tight = ramFreeGb < keptFree(COMFORTABLE_RAM, ramTotalGb);
  if (ramFreeGb < keptFree(CRITICAL_RAM, ramTotalGb) || (tight && swapUsedMb > OLD_SWAP_MB)) return "congested";
  return tight ? "warm" : "healthy";
};

/** Queues with the same key share one limit. */
export const resourceKey = ({ name, resource }: WorkerQueue): string => (resource === "provider" ? `provider:${name}` : resource);

/** A queue of this worker, or one of another worker of its machine. */
export interface MachineQueue extends WorkerQueue {
  readonly isOthers?: boolean | undefined;
}
const isOthers = (queue: MachineQueue): boolean => queue.isOthers === true;

/**
 * Another worker's queue. How many tasks it runs is that worker's own business, except on the GPU: so any other
 * queue has a name that none of this worker's can have, and always a slot.
 */
export const othersQueue = (queue: WorkerQueue): MachineQueue =>
  queue.resource === "gpu" ? { ...queue, isOthers: true } : { ...queue, name: "another worker's", slots: Number.POSITIVE_INFINITY, isOthers: true };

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
  now: {
    readonly running: number;
    /** On the GPU, how many tasks this machine's other workers have there. */
    readonly othersRunning?: number;
    /** On the GPU, when the last of all tasks there started. */
    readonly lastStartMs?: number;
    readonly load: HostLoad;
    readonly rateLimited: boolean;
    readonly atMs: number;
  },
): ResourceState => {
  const { load, running, othersRunning = 0, lastStartMs = Number.NEGATIVE_INFINITY } = now;
  const resource = queues[0]?.resource;
  const memory = memoryPressure(load);
  const isFull =
    memory === "congested" ||
    (resource === "general" && load.cpuBusy > CPU_FULL) ||
    (resource === "gpu" && (load.gpuMemoryFull ?? 0) > GPU_MEMORY_FULL) ||
    (resource === "provider" && now.rateLimited);
  const slots = slotsOf(queues);
  // A GPU that cannot be read counts as busy, and so does one whose reading cannot show all that runs there.
  const isShown = now.atMs - lastStartMs >= SHOWN_AFTER_MS;
  const isBusy = (resource === "general" && load.cpuBusy >= CPU_ROOM) || (resource === "gpu" && (!isShown || (load.gpuBusy ?? 1) >= GPU_ROOM));
  const isRoomy = memory === "healthy" && !isBusy;
  // The GPU's tasks are few and differ a lot, so room there was for others before says nothing about the next.
  const onGpu = running + othersRunning;
  const atMost = resource === "gpu" ? Math.max(1, Math.min(slots + othersRunning, isRoomy ? onGpu + 1 : onGpu)) : Number.POSITIVE_INFINITY;
  if (now.atMs < state.holdUntilMs) return { ...state, limit: Math.min(state.limit, atMost) };
  if (isFull) return { limit: Math.min(Math.max(1, Math.floor(state.limit / 2)), atMost), holdUntilMs: now.atMs + BACK_OFF_MS };
  if (resource === "gpu") return { ...state, limit: atMost };
  return isRoomy && running >= state.limit && state.limit < slots ? { ...state, limit: state.limit + 1 } : state;
};

/** A task that waits for one slot in each of these queues. */
export interface WaitingTask {
  readonly queues: ReadonlyArray<MachineQueue>;
  readonly sinceMs: number;
  /** Its run waits on the control plane: it keeps its turn here, but cannot start before it is claimed. */
  readonly isAway?: boolean | undefined;
}

export interface WorkerNow {
  /** The queue of every slot that is held, by the tasks of this worker and of the machine's others. */
  readonly running: ReadonlyArray<MachineQueue>;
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

/**
 * How many more tasks of a queue there are slots for. A GPU queue's are the machine's, so tasks of other workers in a
 * queue of that name take some too. Should the workers disagree on how many there are, the largest number counts, so
 * that no task waits for a queue to empty which others keep half full, and each worker keeps to its own as well.
 */
export const slotsLeft = (queue: MachineQueue, held: ReadonlyArray<MachineQueue>): number => {
  const same = held.filter(({ name, resource }) => name === queue.name && resource === queue.resource);
  const left = Math.max(queue.slots, ...same.map(({ slots }) => slots)) - same.length;
  // Another worker tells of a task only while it has a slot of its own for it.
  return isOthers(queue) ? left : Math.min(left, queue.slots - same.filter((each) => !isOthers(each)).length);
};
const hasSlot = (queue: MachineQueue, held: ReadonlyArray<MachineQueue>): boolean => slotsLeft(queue, held) > 0;

type RoomNow = Pick<WorkerNow, "limitOf" | "load">;
const countBeside = (queue: WorkerQueue, held: ReadonlyArray<WorkerQueue>): number =>
  held.filter((each) => resourceKey(each) === resourceKey(queue)).length;

/** Whether the queue has a slot and, for all but the GPU, a place within the limit, which only its worker's own tasks take. */
const hasPlace = (queue: MachineQueue, task: ReadonlyArray<MachineQueue>, held: ReadonlyArray<MachineQueue>, { limitOf, load }: RoomNow): boolean => {
  if (!hasSlot(queue, held)) return false;
  if (queue.resource === "gpu" || isOthers(queue)) return true;
  const own = held.filter((each) => !isOthers(each));
  const beside = countBeside(queue, own);
  return beside === 0 || (beside < limitOf(queue) && (queue.resource === "general" || fits(queue, task, own, load)));
};

/** What the tasks of all the machine's workers take: a place on the GPU, and memory. The processor's reading shows them all as it is. */
const isShareFree = (queue: MachineQueue, task: ReadonlyArray<MachineQueue>, held: ReadonlyArray<MachineQueue>, { limitOf, load }: RoomNow): boolean => {
  const beside = countBeside(queue, held);
  if (queue.resource === "provider" || beside === 0) return true;
  return (queue.resource === "general" || beside < limitOf(queue)) && fits(queue, task, held, load);
};

const hasRoom = (queue: MachineQueue, task: ReadonlyArray<MachineQueue>, held: ReadonlyArray<MachineQueue>, now: RoomNow): boolean =>
  hasPlace(queue, task, held, now) && isShareFree(queue, task, held, now);

/** Whether a task waits for nothing that its own worker's tasks have: only then do the machine's other workers leave it its turn. */
export const hasOwnRoom = (queues: ReadonlyArray<MachineQueue>, now: WorkerNow): boolean => {
  const own = now.running.filter((each) => !isOthers(each));
  return queues.every((queue) => hasPlace(queue, queues, own, now));
};

/** What a task that needs several is kept first. The GPU comes last: it is the dearest to keep idle. */
const KEEP_ORDER = { provider: 0, general: 1, gpu: 2 };

/**
 * The worker as a task finds it, once those `ahead` of it have what is theirs. One that has waited too long
 * keeps room: in one queue after the other, up to the first that has none yet, which then empties. A queue
 * whose slots are all taken keeps nothing from the others, for the next one to come free is the task's anyway.
 *
 * Another worker's task that may start now has its room from the start, for its worker is about to see that.
 * Until then nothing goes beside it on the GPU: that worker has a reading of its own, and may allow fewer.
 */
const afterThose = (ahead: ReadonlyArray<WaitingTask>, now: WorkerNow): WorkerNow => {
  const held = [...now.running];
  let isGpuPromised = false;
  const then: WorkerNow = { ...now, running: held, limitOf: (queue) => (isGpuPromised && queue.resource === "gpu" ? 0 : now.limitOf(queue)) };
  for (const { queues, sinceMs } of ahead) {
    const isStarting = queues.every((queue) => isOthers(queue) && hasRoom(queue, queues, held, then));
    if (!isStarting && now.atMs - sinceMs < OVERDUE_AFTER_MS) continue;
    for (const queue of [...queues].sort((a, b) => KEEP_ORDER[a.resource] - KEEP_ORDER[b.resource])) {
      if (!hasSlot(queue, held)) break;
      const isFree = hasRoom(queue, queues, held, then);
      held.push(queue);
      if (!isFree) break;
    }
    isGpuPromised ||= isStarting && queues.some(({ resource }) => resource === "gpu");
  }
  return then;
};

/**
 * Whether a task that needs these queues may start now, while the tasks `ahead` have waited longer. It may
 * when each queue has a slot, and its resource either runs nothing else or has room beside what it runs.
 */
export const mayStart = (queues: ReadonlyArray<MachineQueue>, { ahead, ...now }: WorkerNow & { readonly ahead: ReadonlyArray<WaitingTask> }): boolean => {
  const then = afterThose(ahead, now);
  return queues.every((queue) => hasRoom(queue, queues, then.running, then));
};

/** Which of this worker's tasks to start now, if any: the first that may. `waiting` begins with the one that has waited longest. */
export const nextToStart = <T extends WaitingTask>(waiting: ReadonlyArray<T>, now: WorkerNow): T | undefined =>
  waiting.find(
    (task, index) => task.isAway !== true && !task.queues.some(isOthers) && mayStart(task.queues, { ...now, ahead: waiting.slice(0, index) }),
  );
