/**
 * How much work of each kind a worker takes on. A worker queue is one capability with a ceiling, such as one
 * GPU job, four agents and three renders. Its limit moves between one and the ceiling with the load
 * that queue is bound by: free memory for all of them, then the GPU, the processor, or a provider
 * that answers "too many requests". It rises by one while every slot is in use and there is room,
 * and halves when the queue is saturated.
 */

const RESOURCES = ["gpu", "general", "provider"] as const;
/** What a queue's tasks use up: the GPU, this machine's processor and memory, or a rate limit elsewhere. */
export type WorkerResource = (typeof RESOURCES)[number];

export interface WorkerQueue {
  /** The capability that steps ask for in `needs`. */
  readonly name: string;
  /** How many of its tasks may ever run at once. */
  readonly slots: number;
  readonly resource: WorkerResource;
  /** What one task takes of the GPU's own memory, or of the host's for any other queue and for a GPU that shares it. */
  readonly memoryGb?: number | undefined;
}

/** Worker queues as a script writes them: `{ film: { slots: 2, resource: "gpu", memoryGb: 20 }, agent: 4 }`. A number is its slots. */
export type WorkerQueueSettings = Readonly<Record<string, number | (Pick<WorkerQueue, "slots" | "memoryGb"> & { readonly resource?: WorkerResource | undefined })>>;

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

/** What a queue uses up when nobody says, by its name. */
const resourceOf = (name: string): WorkerResource =>
  name.startsWith("gpu") ? "gpu" : name.startsWith("agent") || name.startsWith("media:") ? "provider" : "general";

export const workerQueue = (name: string, settings: WorkerQueueSettings[string]): WorkerQueue => {
  const { slots, resource = resourceOf(name), memoryGb } = typeof settings === "number" ? { slots: settings } : settings;
  return { name, slots, resource, ...(memoryGb === undefined ? {} : { memoryGb }) };
};

type Read<A> = ({ readonly ok: true } & A) | { readonly ok: false; readonly message: string };
const unreadable = (message: string) => ({ ok: false, message }) as const;

/** The queues these settings describe, or what is wrong with them. */
export const readWorkerQueues = (settings: WorkerQueueSettings): Read<{ readonly queues: ReadonlyArray<WorkerQueue> }> => {
  const queues = Object.entries(settings).map(([name, each]) => workerQueue(name, each));
  if (queues.length === 0) return unreadable("None are listed");
  for (const { name, slots, memoryGb } of queues) {
    if (!/^[\w:.-]+$/.test(name)) return unreadable(`"${name}" cannot be the name of a queue: use letters, digits, ":", "." and "-"`);
    if (!Number.isInteger(slots) || slots < 1 || slots > 999) return unreadable(`"${name}" needs a whole number of slots, from 1 to 999`);
    if (memoryGb !== undefined && !(memoryGb > 0 && Number.isFinite(memoryGb))) return unreadable(`The memory of "${name}" must be more than 0 GB`);
  }
  return { ok: true, queues };
};

/** The same settings as text, for an environment variable: "film=2@gpu:20gb,agent=4,render=3@general". */
export const parseWorkerQueues = (text: string): Read<{ readonly settings: WorkerQueueSettings }> => {
  const settings = new Map<string, WorkerQueueSettings[string]>();
  for (const part of text.split(",").map((piece) => piece.trim())) {
    if (part === "") continue;
    const [, name, slots, tag, memoryGb] = /^([\w:.-]+)=(\d+)(?:@(\w+))?(?::(\d+(?:\.\d+)?)gb)?$/i.exec(part) ?? [];
    if (name === undefined) return unreadable(`"${part}" is not a worker queue: write name=slots, such as agent=4, or name=slots@resource:memory, such as film=2@gpu:20gb`);
    const resource = RESOURCES.find((each) => each === tag);
    if (tag !== undefined && resource === undefined) return unreadable(`"${part}" uses up "${tag}", which is none of ${RESOURCES.join(", ")}`);
    if (settings.has(name)) return unreadable(`The queue "${name}" is listed twice`);
    settings.set(name, { slots: Number(slots), resource, ...(memoryGb === undefined ? {} : { memoryGb: Number(memoryGb) }) });
  }
  return { ok: true, settings: Object.fromEntries(settings) };
};

/** A queue as that text says it, with its resource always. */
export const workerQueueText = ({ name, slots, resource, memoryGb }: WorkerQueue): string =>
  `${name}=${slots}@${resource}${memoryGb === undefined ? "" : `:${memoryGb}gb`}`;

/** Start low where memory or the processor decides, and full where only a provider's answer can. */
export const initialQueueState = ({ slots, resource }: WorkerQueue): WorkerQueueState => ({ limit: resource === "provider" ? slots : Math.min(2, slots), holdUntilMs: 0 });

/** The queue's limit after a look at the host. `rateLimited` says a provider refused this queue's work since the last look. */
export const nextQueueState = (
  { slots, resource }: WorkerQueue,
  state: WorkerQueueState,
  now: { readonly inFlight: number; readonly load: HostLoad; readonly rateLimited: boolean; readonly atMs: number },
): WorkerQueueState => {
  const { load } = now;
  const memory = memoryPressure(load);
  const gpuMemoryFull = load.gpuMemoryFull ?? 0;
  const saturated =
    memory === "congested" ||
    (resource === "general" && load.cpuBusy > CPU_FULL) ||
    (resource === "gpu" && gpuMemoryFull > GPU_MEMORY_FULL) ||
    (resource === "provider" && now.rateLimited);
  const held = now.atMs < state.holdUntilMs;
  if (saturated) {
    return held ? state : { limit: Math.max(1, Math.floor(state.limit / 2)), holdUntilMs: now.atMs + QUEUE_HOLD_MS };
  }
  const room = resource === "general" ? load.cpuBusy < CPU_ROOM : resource === "gpu" ? (load.gpuBusy ?? 1) < GPU_ROOM && gpuMemoryFull < GPU_MEMORY_ROOM : true;
  const wanted = now.inFlight >= state.limit;
  return held || memory !== "healthy" || !room || !wanted || state.limit >= slots ? state : { ...state, limit: state.limit + 1 };
};
