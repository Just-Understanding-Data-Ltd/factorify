import {
  type HostLoad,
  initialResourceState,
  mayStart,
  nextResourceState,
  nextToStart,
  resourceKey,
  type ResourceState,
  type WaitingTask,
  type WorkerQueue,
  type WorkerQueueLoad,
} from "@tx-agent-kit/application/control-plane/worker";
import { agentCapability } from "@tx-agent-kit/sdk/settings";
import { Deferred, Effect, type Scope, Semaphore } from "effect";

/** A queue for agents of every kind, by either of its names. Without one a worker asks no agents. */
export const isAgentQueue = ({ name }: WorkerQueue): boolean => name === "agent" || name === "agent-bridge";

/** What the control plane answers to a claim, as far as the queues go by it. */
interface ClaimAnswer {
  readonly job: object | null;
  /** What the first run in line needs, when this worker has it but had no room. */
  readonly passedOver?: ReadonlyArray<string> | undefined;
}

/** A step that asked for room. It waits, holds a slot in each of its queues, or has left. */
interface Asking extends WaitingTask {
  readonly started: Deferred.Deferred<void>;
}

const sameQueues = (one: ReadonlyArray<WorkerQueue>, other: ReadonlyArray<WorkerQueue>): boolean =>
  one.length === other.length && one.every((queue) => other.includes(queue));

/**
 * What a worker's queues hold and who waits for them. The rules for who may start are in the hosts domain.
 * `unlimited` are the capabilities the worker has without a queue. There is always room for them, except
 * that asking one agent, such as "agent:claude", takes a slot of the queue for all agents. The list may change.
 */
export const makeQueueKeeper = (
  queues: ReadonlyArray<WorkerQueue>,
  {
    unlimited = [],
    onBackOff = () => undefined,
    clock = Date.now,
  }: {
    readonly unlimited?: ReadonlyArray<string>;
    /** Told when a resource was full and its queues may run fewer tasks for a while. */
    readonly onBackOff?: (resource: string, from: number, to: number) => void;
    readonly clock?: () => number;
  } = {},
) => {
  interface Resource {
    readonly queues: ReadonlyArray<WorkerQueue>;
    state: ResourceState;
    rateLimited: boolean;
  }
  const resources = new Map<string, Resource>();
  for (const queue of queues) {
    const key = resourceKey(queue);
    if (resources.has(key)) continue;
    const sharers = queues.filter((each) => resourceKey(each) === key);
    resources.set(key, { queues: sharers, state: initialResourceState(sharers), rateLimited: false });
  }
  const limitOf = (queue: WorkerQueue): number => resources.get(resourceKey(queue))?.state.limit ?? 0;

  const deciding = Semaphore.makeUnsafe(1);
  /** While the control plane is asked for a run nothing starts, so that what it was told is free stays free. */
  let isClaiming = false;
  const holding = new Set<Asking>();
  /** Those that asked first come first. */
  let waiting: ReadonlyArray<Asking> = [];
  /** The first run in line on the control plane, while this worker has no room for it. */
  let passedOver: WaitingTask | undefined;
  /** Whether that run could come here now: a worker with as many runs as it may have asks for none. */
  let takesRuns = true;
  let load: HostLoad | undefined;

  const now = () => ({ running: [...holding].flatMap((step) => step.queues), limitOf, load, atMs: clock() });
  const inLine = (): ReadonlyArray<WaitingTask | Asking> =>
    passedOver && takesRuns ? [...waiting, passedOver].sort((a, b) => a.sinceMs - b.sinceMs) : waiting;

  const startThoseThatMay = () => {
    if (isClaiming) return;
    for (;;) {
      const next = nextToStart(inLine(), now());
      const step = waiting.find((each) => each === next);
      if (step === undefined) return;
      waiting = waiting.filter((each) => each !== step);
      holding.add(step);
      Deferred.doneUnsafe(step.started, Effect.void);
    }
  };

  const leave = (step: Asking) => {
    waiting = waiting.filter((each) => each !== step);
    holding.delete(step);
    // Also one that only waited may have kept room for itself.
    startThoseThatMay();
  };

  const queueOf = (capability: string) =>
    queues.find(({ name }) => name === capability) ?? (capability.startsWith(agentCapability("")) ? queues.find(isAgentQueue) : undefined);
  /** Two agents of one step share a slot, as two of the same capability do. */
  const queuesOf = (needs: ReadonlyArray<string>): ReadonlyArray<WorkerQueue> => [...new Set(needs.flatMap((need) => queueOf(need) ?? []))];

  const has = (capability: string): boolean => unlimited.includes(capability) || queues.some(({ name }) => name === capability);

  /** The capabilities that a run may be claimed for: the next step of such a run would start here at once. */
  const available = (): ReadonlyArray<string> => {
    const line = inLine();
    const view = { ...now(), ahead: line };
    // The run that was passed over is offered all it needs: the room kept for it must not keep it out.
    const itsTurn = passedOver && mayStart(passedOver.queues, { ...view, ahead: line.slice(0, line.indexOf(passedOver)) }) ? passedOver.queues : [];
    const isFree = (queue: WorkerQueue) => itsTurn.includes(queue) || mayStart([queue], view);
    return [
      ...queues.filter(isFree).map(({ name }) => name),
      ...unlimited.filter((capability) => {
        const queue = queueOf(capability);
        return queue === undefined || isFree(queue);
      }),
    ];
  };

  const hear = ({ job, passedOver: needs = [] }: ClaimAnswer) => {
    const wanted = queuesOf(needs);
    if (wanted.length > 0) {
      const before = passedOver && sameQueues(passedOver.queues, wanted) ? passedOver : undefined;
      passedOver = before ?? { queues: wanted, sinceMs: clock(), isAway: true };
    } else if (job === null) {
      passedOver = undefined;
    }
  };

  return {
    has,
    available,
    /**
     * Room for a step for as long as the scope is open, in all of its queues at once or in none, so that two
     * steps cannot each hold what the other waits for; "elsewhere" when this worker cannot give it, or not now.
     */
    room: (needs: ReadonlyArray<string>, wait: boolean): Effect.Effect<"taken" | "elsewhere", never, Scope.Scope> => {
      if (!needs.every(has)) return Effect.succeed("elsewhere");
      const wanted = queuesOf(needs);
      if (wanted.length === 0) return Effect.succeed("taken");
      return Effect.gen(function* () {
        const started = Deferred.makeUnsafe<void>();
        const step = yield* deciding.withPermits(1)(
          Effect.acquireRelease(
            Effect.sync((): Asking => {
              // A run that was passed over comes with its next step alone, and has its turn by when it was first told of.
              const turn = !wait && passedOver && sameQueues(passedOver.queues, wanted) ? passedOver : undefined;
              const asking = { queues: wanted, sinceMs: turn?.sinceMs ?? clock(), started };
              waiting = [...waiting, asking].sort((a, b) => a.sinceMs - b.sinceMs);
              if (turn) passedOver = undefined;
              startThoseThatMay();
              if (!wait && !holding.has(asking)) {
                passedOver ??= turn;
                leave(asking);
              }
              return asking;
            }),
            (asking) => Effect.sync(() => leave(asking)),
          ),
        );
        if (holding.has(step)) return "taken";
        if (!wait) return "elsewhere";
        return yield* Deferred.await(started).pipe(Effect.onInterrupt(() => Effect.sync(() => leave(step))), Effect.as("taken" as const));
      });
    },
    /** Ask for a run with the room there is. */
    claimWithRoom: <A extends ClaimAnswer, E, R>(claim: (room: ReadonlyArray<string>) => Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      deciding.withPermits(1)(
        Effect.suspend(() => {
          isClaiming = true;
          takesRuns = true;
          return claim(available());
        }).pipe(
          Effect.tap((answer) => Effect.sync(() => hear(answer))),
          Effect.ensuring(
            Effect.sync(() => {
              isClaiming = false;
              startThoseThatMay();
            }),
          ),
        ),
      ),
    /** The worker asks for no more runs for now, so nothing is kept for one. */
    takeNoRuns: () => {
      if (!takesRuns) return;
      takesRuns = false;
      startThoseThatMay();
    },
    /** A provider refused work that ran in these queues. */
    rateLimited: (capabilities: ReadonlyArray<string>) => {
      for (const queue of queuesOf(capabilities)) {
        const resource = resources.get(resourceKey(queue));
        if (resource) resource.rateLimited = true;
      }
    },
    /** Set every resource's limit by what the host is doing now. */
    look: (reading: HostLoad) => {
      const atMs = clock();
      // One failed reading must not make the GPU look like one that shares the host's memory.
      load = { ...reading, gpuMemoryTotalGb: reading.gpuMemoryTotalGb ?? load?.gpuMemoryTotalGb };
      const { running } = now();
      for (const [key, resource] of resources) {
        const { state, rateLimited } = resource;
        const taken = running.filter((queue) => resourceKey(queue) === key).length;
        resource.state = nextResourceState(resource.queues, state, { running: taken, load, rateLimited, atMs });
        resource.rateLimited = false;
        if (resource.state.holdUntilMs !== state.holdUntilMs && resource.state.limit < state.limit) onBackOff(key, state.limit, resource.state.limit);
      }
      startThoseThatMay();
    },
    /** Each queue as it is now. `limit` is how many of its tasks may run beside what the resource's other queues run. */
    report: (): ReadonlyArray<WorkerQueueLoad> => {
      const { running } = now();
      return queues.map((queue) => {
        const key = resourceKey(queue);
        const own = running.filter((each) => each === queue).length;
        const others = running.filter((each) => resourceKey(each) === key).length - own;
        return {
          name: queue.name,
          resource: queue.resource,
          limit: Math.min(queue.slots, Math.max(0, limitOf(queue) - others)),
          slots: queue.slots,
          running: own,
          waiting: waiting.filter((step) => step.queues.includes(queue)).length,
        };
      });
    },
    /** How many tasks may run at once in all. */
    limit: () => [...resources.values()].reduce((sum, { state }) => sum + state.limit, 0),
  };
};

export type QueueKeeper = ReturnType<typeof makeQueueKeeper>;
