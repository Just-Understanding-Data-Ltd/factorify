import { type HostLoad, initialLaneState, type Lane, type LaneState, nextLaneState } from "@tx-agent-kit/application/control-plane/worker";
import { Effect, Semaphore } from "effect";

/** What a worker's lanes hold now. The rules for their limits are in the hosts domain. */
export const makeLaneKeeper = (lanes: ReadonlyArray<Lane>, onChange: (lane: Lane, from: number, to: number) => void = () => undefined) => {
  const slots = lanes.map((lane): { readonly lane: Lane; state: LaneState; inFlight: number; rateLimited: boolean } => ({
    lane,
    state: initialLaneState(lane),
    inFlight: 0,
    rateLimited: false,
  }));
  const deciding = Semaphore.makeUnsafe(1);

  /** The capabilities whose lanes have a free slot. */
  const available = (): ReadonlyArray<string> =>
    slots.filter(({ state, inFlight }) => inFlight < state.limit).map(({ lane }) => lane.capability);

  return {
    available,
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
            const wanted = needs(given);
            const held = slots.filter(({ lane }) => wanted.includes(lane.capability));
            for (const slot of held) slot.inFlight += 1;
            let released = false;
            return {
              given,
              release: () => {
                if (released) return;
                released = true;
                for (const slot of held) slot.inFlight -= 1;
              },
            };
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
    },
    totals: () => ({
      limit: slots.reduce((sum, { state }) => sum + state.limit, 0),
      inFlight: slots.reduce((sum, { inFlight }) => sum + inFlight, 0),
    }),
  };
};

export type LaneKeeper = ReturnType<typeof makeLaneKeeper>;
