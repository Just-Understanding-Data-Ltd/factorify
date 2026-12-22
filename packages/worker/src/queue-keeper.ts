import { type HostLoad, initialQueueState, nextQueueState, type WorkerQueue, type WorkerQueueState } from "@tx-agent-kit/application/control-plane/worker";
import { agentCapability } from "@tx-agent-kit/sdk/settings";
import { Deferred, Effect, type Scope, Semaphore } from "effect";

/** A queue for agents of every kind, by either of its names. Without one a worker asks no agents. */
export const isAgentQueue = ({ capability }: WorkerQueue): boolean => capability === "agent" || capability === "agent-bridge";

/**
 * What a worker's queues hold now. The rules for their limits are in the hosts domain. `unlimited` are
 * the capabilities the worker has without a queue. There is always room for them, except that asking one
 * agent, such as "agent:claude", takes a slot of the queue for all agents. The list may change.
 */
export const makeQueueKeeper = (
  queues: ReadonlyArray<WorkerQueue>,
  onChange: (queue: WorkerQueue, from: number, to: number) => void = () => undefined,
  unlimited: ReadonlyArray<string> = [],
) => {
  const slots = queues.map((queue): { readonly queue: WorkerQueue; state: WorkerQueueState; inFlight: number; rateLimited: boolean } => ({
    queue,
    state: initialQueueState(queue),
    inFlight: 0,
    rateLimited: false,
  }));
  const deciding = Semaphore.makeUnsafe(1);

  /** Those waiting for room, each told once when some may have come free. */
  const waiting = new Set<Deferred.Deferred<void>>();
  const roomMayBeFree = () => {
    // Emptied first: one that finds no room again waits anew at once.
    const all = [...waiting];
    waiting.clear();
    for (const told of all) Deferred.doneUnsafe(told, Effect.void);
  };

  const slotOf = (capability: string) =>
    slots.find(({ queue }) => queue.capability === capability) ??
    (capability.startsWith(agentCapability("")) ? slots.find(({ queue }) => isAgentQueue(queue)) : undefined);
  const hasRoom = ({ state, inFlight }: (typeof slots)[number]): boolean => inFlight < state.limit;

  const has = (capability: string): boolean => unlimited.includes(capability) || slots.some(({ queue }) => queue.capability === capability);

  /** The capabilities whose queues have a free slot, and those that need none. */
  const available = (): ReadonlyArray<string> => [
    ...slots.filter(hasRoom).map(({ queue }) => queue.capability),
    ...unlimited.filter((capability) => {
      const slot = slotOf(capability);
      return slot === undefined || hasRoom(slot);
    }),
  ];

  const hold = (wanted: ReadonlyArray<string>): (() => void) => {
    // Two agents of one step share a slot, as two of the same capability do.
    const held = new Set(wanted.flatMap((capability) => slotOf(capability) ?? []));
    for (const slot of held) slot.inFlight += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const slot of held) slot.inFlight -= 1;
      roomMayBeFree();
    };
  };

  /** All of the slots at once or none, so that two steps cannot each hold what the other waits for. */
  const room = (needs: ReadonlyArray<string>, wait: boolean): Effect.Effect<"taken" | "elsewhere", never, Scope.Scope> => {
    if (!needs.every(has)) return Effect.succeed("elsewhere");
    if (needs.length === 0) return Effect.succeed("taken");
    const attempt = Effect.suspend((): Effect.Effect<"taken" | "elsewhere" | Deferred.Deferred<void>, never, Scope.Scope> => {
      const free = available();
      if (needs.every((need) => free.includes(need))) {
        const release = hold(needs);
        return Effect.as(Effect.addFinalizer(() => Effect.sync(release)), "taken");
      }
      if (!wait) return Effect.succeed("elsewhere");
      const told = Deferred.makeUnsafe<void>();
      waiting.add(told);
      return Effect.succeed(told);
      // Uninterruptible, so a slot is never held without its release.
    }).pipe(Effect.uninterruptible);
    return deciding.withPermits(1)(attempt).pipe(
      Effect.flatMap((answer) =>
        typeof answer === "string"
          ? Effect.succeed(answer)
          : Deferred.await(answer).pipe(
              Effect.onInterrupt(() => Effect.sync(() => waiting.delete(answer))),
              Effect.andThen(Effect.suspend(() => room(needs, wait))),
            ),
      ),
    );
  };

  return {
    has,
    available,
    /** Room for a step for as long as the scope is open; "elsewhere" when this worker cannot give it, or not now. */
    room,
    /** Ask for work with the room there is. No step takes a slot meanwhile, so the answer is about what is free. */
    askWithRoom: <A, E, R>(ask: (room: ReadonlyArray<string>) => Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      deciding.withPermits(1)(Effect.suspend(() => ask(available()))),
    /** A provider refused work that ran in these queues. */
    rateLimited: (capabilities: ReadonlyArray<string>) => {
      for (const capability of capabilities) {
        const slot = slotOf(capability);
        if (slot) slot.rateLimited = true;
      }
    },
    /** Set every queue's limit by what the host is doing now. */
    adjust: (load: HostLoad, atMs: number) => {
      for (const slot of slots) {
        const { queue, state, inFlight, rateLimited } = slot;
        const next = nextQueueState(queue, state, { inFlight, load, rateLimited, atMs });
        slot.rateLimited = false;
        slot.state = next;
        if (next.limit !== state.limit) onChange(queue, state.limit, next.limit);
      }
      roomMayBeFree();
    },
    totals: () => ({
      limit: slots.reduce((sum, { state }) => sum + state.limit, 0),
      inFlight: slots.reduce((sum, { inFlight }) => sum + inFlight, 0),
    }),
  };
};

export type QueueKeeper = ReturnType<typeof makeQueueKeeper>;
