/**
 * What work cost, and what one good unit of it did. These rules only calculate: whoever reads the runs says how each one
 * ended and which of its tries still count. All amounts are whole millicents.
 */
import { Number as Num, Option, Struct } from "effect";
import type { Costs, Economics, Money } from "./api";
import type { stepUsage } from "./schema";

/** The three ways to say what something cost, as `MoneySchema` has them. They are never added to each other. */
interface Figures<A> {
  readonly billed: A;
  readonly listPrice: A;
  readonly machine: A;
}

/** What tries of a step cost together. */
export interface Cost {
  /** None as long as nobody knows any of it. */
  readonly known: Figures<Option.Option<number>>;
  readonly tries: number;
  /** Of how many tries a part is not known, or all of it. */
  readonly unpriced: Figures<number>;
}

const sum = Num.ReducerSum;
/** Adds up what is known, and leaves out what is not. */
const sumKnown = Option.makeReducer(sum);

export const CostSum = Struct.makeReducer<Cost>({
  known: Struct.makeReducer<Cost["known"]>({ billed: sumKnown, listPrice: sumKnown, machine: sumKnown }),
  tries: sum,
  unpriced: Struct.makeReducer<Cost["unpriced"]>({ billed: sum, listPrice: sum, machine: sum }),
});

const amount = (known: ReadonlyArray<number>, isPartOfIt: boolean): Option.Option<number> =>
  known.length > 0 ? Option.some(Num.sumAll(known)) : isPartOfIt ? Option.none() : Option.some(0);

/** One try of a step, as far as anybody told. */
interface Try {
  /** What the ledger holds for it. */
  readonly billed: number | undefined;
  /** Each answer of its agents, and each program that did not say what it paid. */
  readonly usage: ReadonlyArray<{ readonly authMode: (typeof stepUsage.$inferSelect)["auth_mode"]; readonly listPriceMillicents: number | null }>;
  /** Whether its worker said how it went. One that is too old to say what a step used has not. */
  readonly told: boolean;
}

export const costOfTry = ({ billed, usage, told }: Try): Cost => {
  const paid = billed === undefined ? [] : [billed];
  const unnamed = usage.filter(({ listPriceMillicents }) => listPriceMillicents === null);
  const hidesBill = (!told && billed === undefined) || unnamed.some(({ authMode }) => authMode === "api_key" || authMode === "unknown");
  const hidesPrice = (!told && usage.length === 0) || unnamed.length > 0;
  // What anybody else named is in the ledger already: only a sign-in has its answers priced and not billed.
  const saved = usage.flatMap(({ authMode, listPriceMillicents: price }) => (price !== null && authMode === "oauth" ? [price] : []));
  return {
    known: { billed: amount(paid, hidesBill), listPrice: amount([...paid, ...saved], hidesPrice), machine: Option.none() },
    tries: 1,
    // No machine has a rate yet.
    unpriced: { billed: hidesBill ? 1 : 0, listPrice: hidesPrice ? 1 : 0, machine: 1 },
  };
};

/** Money without a try of its own: what a step noted that it had bought, such as one picture. */
export const costOfNote = (millicents: number): Cost => ({
  ...CostSum.initialValue,
  known: { billed: Option.some(millicents), listPrice: Option.some(millicents), machine: Option.none() },
});

/**
 * How a run ended. One that is `replaced` was good, and the run that had asked for it threw its work away. `scrap` failed,
 * was rejected, ran out of time or was called bad afterwards, and somebody `stopped` the ones they cancelled or terminated.
 */
export type Ending = "good" | "replaced" | "scrap" | "stopped" | "open";

/**
 * How a run counts as a part of the one above it. What that came to decides: whatever was made for it is lost with it. A
 * good one was made in spite of the runs below it that came to nothing, so those are work that was done again.
 */
export const within = (above: Ending, own: Ending): Ending => (above !== "good" ? above : own === "good" || own === "open" ? own : "replaced");

/** Some runs together: how many there are of each kind, what the good ones made and what each kind cost. */
export interface Totals {
  readonly runs: { readonly [ending in Ending]: number };
  /** By who approved the work. */
  readonly units: { readonly person: number; readonly rule: number; readonly nobody_yet: number; readonly no_review: number };
  readonly lines: { readonly [line in "making" | "rework" | "scrap" | "stopped" | "open"]: Cost };
}

export const LinesSum = Struct.makeReducer<Totals["lines"]>({ making: CostSum, rework: CostSum, scrap: CostSum, stopped: CostSum, open: CostSum });

export const TotalsSum = Struct.makeReducer<Totals>({
  runs: Struct.makeReducer<Totals["runs"]>({ good: sum, replaced: sum, scrap: sum, stopped: sum, open: sum }),
  units: Struct.makeReducer<Totals["units"]>({ person: sum, rule: sum, nobody_yet: sum, no_review: sum }),
  lines: LinesSum,
});

export interface RunCost {
  /** Of the tries whose work still counts. */
  readonly stands: Cost;
  /** Of those that failed, were cut off or were sent back. */
  readonly redone: Cost;
}

/** What a run cost, on the lines that its end puts it on. */
export const linesOf = (ending: Ending, { stands, redone }: RunCost): Totals["lines"] =>
  ending === "good"
    ? { ...LinesSum.initialValue, making: stands, rework: redone }
    : { ...LinesSum.initialValue, [ending === "replaced" ? "rework" : ending]: CostSum.combine(stands, redone) };

/** How a run ended, what it cost by itself, and what it made if that was good. */
export interface EndedRun {
  readonly ending: Ending;
  readonly cost: RunCost;
  readonly units: number;
  readonly approvedBy: keyof Totals["units"];
}

/** One run by itself. Only a good one makes anything. */
export const totalsOf = (run: EndedRun): Totals => {
  const { runs, units } = TotalsSum.initialValue;
  return {
    runs: { ...runs, [run.ending]: 1 },
    units: run.ending === "good" ? { ...units, [run.approvedBy]: run.units } : units,
    lines: linesOf(run.ending, run.cost),
  };
};

/** Nothing for something of which nobody knows the price would say that it was free. */
const told = ({ known, unpriced }: Cost, figure: keyof Money): number | null => Option.getOrElse(known[figure], () => (unpriced[figure] > 0 ? null : 0));

const tellCost = (cost: Cost) => ({
  billed: told(cost, "billed"),
  listPrice: told(cost, "listPrice"),
  machine: told(cost, "machine"),
  tries: cost.tries,
  unpriced: cost.unpriced,
});

export const tellCosts = ({ runs, lines: { making, rework, scrap, stopped, open } }: Totals): Costs => ({
  runs,
  making: tellCost(making),
  rework: tellCost(rework),
  scrap: tellCost(scrap),
  stopped: tellCost(stopped),
  total: tellCost(CostSum.combineAll([making, rework, scrap, stopped])),
  open: tellCost(open),
});

/** With what one unit cost, when the factory says what a run makes. */
export const tellEconomics = (totals: Totals, hasUnit: boolean): Economics => {
  const costs = tellCosts(totals);
  if (!hasUnit) return { ...costs, units: null, perUnit: null };
  const { person, rule, nobody_yet: notJudgedYet, no_review: noReview } = totals.units;
  const made = person + rule + notJudgedYet + noReview;
  const share = (of: number | null) => (of === null ? null : Math.round(of / made));
  const each = ({ billed, listPrice, machine }: Money): Money => ({ billed: share(billed), listPrice: share(listPrice), machine: share(machine) });
  const { making, rework, scrap, stopped, total } = costs;
  return {
    ...costs,
    units: { made, approvedByPerson: person, approvedByRule: rule, notJudgedYet, noReview },
    perUnit: made === 0 ? null : { making: each(making), rework: each(rework), scrap: each(scrap), stopped: each(stopped), total: each(total) },
  };
};
