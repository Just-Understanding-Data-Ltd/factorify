/**
 * How much work of each kind a worker takes on. A worker queue is one capability with a ceiling, such as one
 * GPU job, four agents and three renders. Its limit moves between one and the ceiling with the load
 * that queue is bound by: free memory for all of them, then the GPU, the processor, or a provider
 * that answers "too many requests". It rises by one while every slot is in use and there is room,
 * and halves when the queue is saturated.
 */

/** What a queue runs out of first, besides memory. */
export type QueueBound = "gpu" | "cpu" | "quota";

export interface WorkerQueue {
  readonly capability: string;
  readonly max: number;
  readonly bound: QueueBound;
}

export interface WorkerQueueState {
  readonly limit: number;
  /** The limit does not rise before this time, so a queue that backed off does not climb straight back. */
  readonly holdUntilMs: number;
}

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
export const QUEUE_HOLD_MS = 60_000;

/** macOS leaves pages in swap long after pressure passes, so swap counts only while free memory is also low. */
export const memoryPressure = ({ ramFreeGb, ramTotalGb, swapUsedMb }: Pick<HostLoad, "ramFreeGb" | "ramTotalGb" | "swapUsedMb">): MemoryPressure => {
  const below = ({ gb, share }: typeof COMFORTABLE_RAM) => ramFreeGb < Math.min(gb, ramTotalGb * share);
  const tight = below(COMFORTABLE_RAM);
  if (below(CRITICAL_RAM) || (tight && swapUsedMb > OLD_SWAP_MB)) return "congested";
  return tight ? "warm" : "healthy";
};

/** A GPU queue is named gpu…, a processor queue render… or cpu…; anything else waits on a provider's quota. */
const boundOf = (capability: string): QueueBound =>
  capability.startsWith("gpu") ? "gpu" : /^(render|cpu)/.test(capability) ? "cpu" : "quota";

export const workerQueue = (capability: string, max: number): WorkerQueue => ({ capability, max, bound: boundOf(capability) });

/** Worker queues as text: "gpu=1,agent=4,render=3". */
export const parseWorkerQueues = (
  text: string,
): { readonly ok: true; readonly queues: ReadonlyArray<WorkerQueue> } | { readonly ok: false; readonly message: string } => {
  const queues: Array<WorkerQueue> = [];
  for (const part of text.split(",").map((piece) => piece.trim())) {
    if (part === "") continue;
    const match = /^([\w:.-]+)=(\d{1,3})$/.exec(part);
    const capability = match?.[1];
    const max = Number(match?.[2]);
    if (capability === undefined || max < 1) return { ok: false, message: `"${part}" is not a worker queue: write capability=slots, such as gpu=1` };
    if (queues.some((earlier) => earlier.capability === capability)) return { ok: false, message: `The queue "${capability}" is listed twice` };
    queues.push(workerQueue(capability, max));
  }
  return queues.length === 0 ? { ok: false, message: "No queues are listed" } : { ok: true, queues };
};

/** Start low where memory or the processor decides, and full where only a provider's answer can. */
export const initialQueueState = ({ max, bound }: WorkerQueue): WorkerQueueState => ({ limit: bound === "quota" ? max : Math.min(2, max), holdUntilMs: 0 });

/** The queue's limit after a look at the host. `rateLimited` says a provider refused this queue's work since the last look. */
export const nextQueueState = (
  { max, bound }: WorkerQueue,
  state: WorkerQueueState,
  now: { readonly inFlight: number; readonly load: HostLoad; readonly rateLimited: boolean; readonly atMs: number },
): WorkerQueueState => {
  const { load } = now;
  const memory = memoryPressure(load);
  const gpuMemoryFull = load.gpuMemoryFull ?? 0;
  const saturated =
    memory === "congested" ||
    (bound === "cpu" && load.cpuBusy > CPU_FULL) ||
    (bound === "gpu" && gpuMemoryFull > GPU_MEMORY_FULL) ||
    (bound === "quota" && now.rateLimited);
  const held = now.atMs < state.holdUntilMs;
  if (saturated) {
    return held ? state : { limit: Math.max(1, Math.floor(state.limit / 2)), holdUntilMs: now.atMs + QUEUE_HOLD_MS };
  }
  const room = bound === "cpu" ? load.cpuBusy < CPU_ROOM : bound === "gpu" ? (load.gpuBusy ?? 1) < GPU_ROOM && gpuMemoryFull < GPU_MEMORY_ROOM : true;
  const wanted = now.inFlight >= state.limit;
  return held || memory !== "healthy" || !room || !wanted || state.limit >= max ? state : { ...state, limit: state.limit + 1 };
};
