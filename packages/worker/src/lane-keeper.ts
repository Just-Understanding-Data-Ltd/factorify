import { type HostLoad, initialLaneState, type Lane, type LaneState, nextLaneState } from "@tx-agent-kit/application/control-plane/worker";
import { Deferred, Effect, type Scope, Semaphore } from "effect";

/**
 * What a worker's lanes hold now. The rules for their limits are in the hosts domain. `unlimited` are
 * the capabilities the worker has without a lane: there is always room for them.
 */
export const makeLaneKeeper = (
  lanes: ReadonlyArray<Lane>,
  onChange: (lane: Lane, from: number, to: number) => void = () => undefined,
  unlimited: ReadonlyArray<string> = [],
) => {
  const slots = lanes.map((lane): { readonly lane: Lane; state: LaneState; inFlight: number; rateLimited: boolean } => ({
    lane,
    state: initialLaneState(lane),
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

  /** The capabilities whose lanes have a free slot, and those that need none. */
  const available = (): ReadonlyArray<string> => [
    ...slots.filter(({ state, inFlight }) => inFlight < state.limit).map(({ lane }) => lane.capability),
    ...unlimited,
  ];

  const hold = (wanted: ReadonlyArray<string>): (() => void) => {
    const held = slots.filter(({ lane }) => wanted.includes(lane.capability));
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
    const known = [...unlimited, ...lanes.map(({ capability }) => capability)];
    if (needs.some((need) => !known.includes(need))) return Effect.succeed("elsewhere");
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
    available,
    /** Room for a step for as long as the scope is open; "elsewhere" when this worker cannot give it, or not now. */
    room,
    /**
     * Ask for work with the room there is, and take the slots of what was given before anyone else
     * asks, so two jobs starting at once cannot both be given a lane's last slot.
     */
    take: <A, E, R>(
      ask: (room: ReadonlyArray<string>) => Effect.Effect<A, E, R>,
      needs: (given: A) => ReadonlyArray<string>,
    ): Effect.Effect<{ readonly given: A; readonly release: () => void }, E, R> =>
      deciding.withPermits(1)(
        Effect.suspend(() => ask(available())).pipe(
          Effect.map((given) => {
            return { given, release: hold(needs(given)) };
          }),
        ),
      ),
    /** A provider refused work that ran in these lanes. */
    rateLimited: (capabilities: ReadonlyArray<string>) => {
      for (const slot of slots) if (capabilities.includes(slot.lane.capability)) slot.rateLimited = true;
    },
    /** Set every lane's limit by what the host is doing now. */
    adjust: (load: HostLoad, atMs: number) => {
      for (const slot of slots) {
        const { lane, state, inFlight, rateLimited } = slot;
        const next = nextLaneState(lane, state, { inFlight, load, rateLimited, atMs });
        slot.rateLimited = false;
        slot.state = next;
        if (next.limit !== state.limit) onChange(lane, state.limit, next.limit);
      }
      roomMayBeFree();
    },
    totals: () => ({
      limit: slots.reduce((sum, { state }) => sum + state.limit, 0),
      inFlight: slots.reduce((sum, { inFlight }) => sum + inFlight, 0),
    }),
  };
};

export type LaneKeeper = ReturnType<typeof makeLaneKeeper>;
