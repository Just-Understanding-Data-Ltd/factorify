/**
 * A worker queue is how much of one kind of work a worker does at once, such as one GPU job, four agents
 * and three renders, and what that work uses up. When a task may start is decided in ./resource-plan.
 */
import { agentCapability } from "@factorify/sdk/settings";

export const WORKER_RESOURCES = ["gpu", "general", "provider"] as const;
/** What a queue's tasks use up: the GPU, this machine's processor and memory, or a rate limit elsewhere. */
export type WorkerResource = (typeof WORKER_RESOURCES)[number];

export interface WorkerQueue {
  /** The capability that steps ask for in `needs`. */
  readonly name: string;
  /** How many of its tasks may ever run at once. */
  readonly slots: number;
  readonly resource: WorkerResource;
  /** What one task takes of the GPU's own memory, or of the host's for any other queue and for a GPU that shares it. */
  readonly memoryGb?: number | undefined;
}

/** A queue for agents of every kind, by either of its names. Without one a worker asks no agents. */
export const isAgentQueue = ({ name }: Pick<WorkerQueue, "name">): boolean => name === "agent" || name === "agent-bridge";

/** The one of these queues that a step with this need takes a slot of; a queue for agents takes those of every kind. */
export const queueFor = <Queue extends Pick<WorkerQueue, "name">>(queues: ReadonlyArray<Queue>, need: string): Queue | undefined =>
  queues.find(({ name }) => name === need) ?? (need.startsWith(agentCapability("")) ? queues.find(isAgentQueue) : undefined);

/** Worker queues as a script writes them: `{ film: { slots: 2, resource: "gpu", memoryGb: 20 }, agent: 4 }`. A number is its slots. */
export type WorkerQueueSettings = Readonly<Record<string, number | (Pick<WorkerQueue, "slots" | "memoryGb"> & { readonly resource?: WorkerResource | undefined })>>;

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
    const resource = WORKER_RESOURCES.find((each) => each === tag);
    if (tag !== undefined && resource === undefined) return unreadable(`"${part}" uses up "${tag}", which is none of ${WORKER_RESOURCES.join(", ")}`);
    if (settings.has(name)) return unreadable(`The queue "${name}" is listed twice`);
    settings.set(name, { slots: Number(slots), resource, ...(memoryGb === undefined ? {} : { memoryGb: Number(memoryGb) }) });
  }
  return { ok: true, settings: Object.fromEntries(settings) };
};

/** A queue as that text says it, with its resource always. */
export const workerQueueText = ({ name, slots, resource, memoryGb }: WorkerQueue): string =>
  `${name}=${slots}@${resource}${memoryGb === undefined ? "" : `:${memoryGb}gb`}`;
