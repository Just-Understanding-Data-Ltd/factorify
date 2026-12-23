/** What goes wrong in a random history, and where. */
import type { Dice } from "./dice";

/** Where in a history something can go wrong. */
export type Place = "call" | "work" | "room" | "queued" | "waiting" | "ended";
const TROUBLES = [
  { what: "the worker dies", places: ["call", "work"], often: 6 },
  { what: "the worker dies when the call has arrived", places: ["call"], often: 6 },
  { what: "the lease runs out and the worker goes on", places: ["call", "work"], often: 6 },
  { what: "the worker stops", places: ["call", "work"], often: 3 },
  { what: "the answer is lost and the call repeated", places: ["call"], often: 4 },
  { what: "the control plane cannot be reached", places: ["call"], often: 2 },
  { what: "the control plane cannot be reached for the answer", places: ["call"], often: 2 },
  { what: "there is no room on the worker", places: ["room"], often: 2 },
  { what: "time passes", places: ["call", "work", "queued", "waiting", "ended"], often: 3 },
  { what: "an answer comes", places: ["call", "work", "queued", "waiting"], often: 10 },
  { what: "a signal comes that does not fit", places: ["call", "work", "queued", "waiting"], often: 2 },
  { what: "something comes too late", places: ["call", "queued", "waiting", "ended"], often: 2 },
  { what: "the run is sent back", places: ["waiting"], often: 14 },
  { what: "the run is resumed", places: ["ended"], often: 5 },
  { what: "the run is cancelled", places: ["call", "work", "queued", "waiting"], often: 20 },
] as const satisfies ReadonlyArray<{ readonly what: string; readonly places: ReadonlyArray<Place>; readonly often: number }>;
type What = (typeof TROUBLES)[number]["what"];
/** These cost the run a try. */
export const LOSSES: ReadonlyArray<What> = [
  "the worker dies",
  "the worker dies when the call has arrived",
  "the lease runs out and the worker goes on",
  "the control plane cannot be reached",
  "the control plane cannot be reached for the answer",
];
export interface Trouble {
  readonly what: What;
  readonly places: ReadonlyArray<Place>;
  /** It happens at the first moment from this one on where it can. */
  readonly at: number;
  /** Decides the rest: which step, which signal, how long. */
  readonly pick: number;
  /** Also when the run has no try left and fails by it. */
  readonly fatal: boolean;
}
export const makeTroubles = (dice: Dice, moments: number): ReadonlyArray<Trouble> => {
  /** Most histories leave out what may change how the run ends, so that the end can be compared. */
  const steady = dice.chance(0.6);
  const cancels = !steady && dice.chance(0.5);
  const bag = TROUBLES.flatMap((trouble) => {
    const { what } = trouble;
    return (what === "the run is sent back" && steady) || (what === "the run is cancelled" && !cancels) ? [] : Array.from({ length: trouble.often }, () => trouble);
  });
  const [first = TROUBLES[0], ...others] = bag;
  return Array.from({ length: 1 + dice.below(9) }, () => ({
    ...dice.pick([first, ...others]),
    at: dice.below(Math.ceil(moments * 1.3)),
    pick: dice.below(1_000_000),
    fatal: dice.chance(0.1),
  })).sort((a, b) => a.at - b.at);
};
