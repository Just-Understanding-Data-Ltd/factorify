import { describe, expect, it } from "vitest";
import { type Cost, CostSum, costOfNote, costOfTry, type Ending, tellEconomics, totalsOf, TotalsSum, within } from "./economics";

/** A try of which everything is known, for this much. */
const paid = (millicents: number) => costOfTry({ billed: millicents, usage: [], told: true });
const NOBODY_KNOWS = costOfTry({ billed: undefined, usage: [{ authMode: "api_key", listPriceMillicents: null }], told: true });

/** A run that ended so, the tries whose work stands and those that were done again. It makes one unit when it is good. */
const aRun = (ending: Ending, stands: ReadonlyArray<Cost>, redone: ReadonlyArray<Cost> = [], approvedBy: "person" | "rule" | "nobody_yet" | "no_review" = "person") =>
  totalsOf({ ending, cost: { stands: CostSum.combineAll(stands), redone: CostSum.combineAll(redone) }, units: 1, approvedBy });

const tell = (...runs: ReadonlyArray<ReturnType<typeof aRun>>) => tellEconomics(TotalsSum.combineAll(runs), true);

describe("what one unit cost", () => {
  it("is what it took to make it and what was done again for it, each told apart", () => {
    expect(tell(aRun("good", [paid(80), paid(13)], [paid(18)]))).toMatchObject({
      runs: { good: 1, replaced: 0, scrap: 0, stopped: 0, open: 0 },
      units: { made: 1, approvedByPerson: 1 },
      making: { billed: 93, tries: 2 },
      rework: { billed: 18, tries: 1 },
      perUnit: { making: { billed: 93 }, rework: { billed: 18 }, scrap: { billed: 0 }, stopped: { billed: 0 }, total: { billed: 111 } },
    });
  });

  it("is not told where nothing good was made, and all that was paid is scrap", () => {
    const failed = tell(aRun("scrap", [paid(93), paid(17)], [paid(18)]));
    expect(failed).toMatchObject({ units: { made: 0 }, making: { billed: 0 }, rework: { billed: 0 }, scrap: { billed: 128, tries: 3 }, total: { billed: 128 }, perUnit: null });
  });

  it("holds what the runs cost that came to nothing, and not those under way, and says how much nobody knows", () => {
    const month = tell(aRun("good", [paid(260), NOBODY_KNOWS], [paid(90)]), aRun("scrap", [paid(60)]), aRun("stopped", [paid(25)]), aRun("open", [paid(1_000)]));
    expect(month).toMatchObject({
      runs: { good: 1, scrap: 1, stopped: 1, open: 1 },
      total: { billed: 435, tries: 5, unpriced: { billed: 1 } },
      open: { billed: 1_000, tries: 1, unpriced: { billed: 0 } },
      perUnit: { making: { billed: 260 }, rework: { billed: 90 }, scrap: { billed: 60 }, stopped: { billed: 25 }, total: { billed: 435 } },
    });
  });

  it("is shared by all that was made, to the millicent", () => {
    const three = tell(aRun("good", [paid(100)]), aRun("good", [paid(100)]), aRun("good", [paid(100)]), aRun("scrap", [paid(50)]));
    expect(three.perUnit).toMatchObject({ making: { billed: 100 }, scrap: { billed: 17 }, total: { billed: 117 } });
  });

  it("is not told of a factory that does not say what a run makes, whatever its runs did", () => {
    const untold = tellEconomics(aRun("good", [paid(5)]), false);
    expect(untold).toMatchObject({ runs: { good: 1 }, making: { billed: 5 }, units: null, perUnit: null });
  });

  it("counts what nobody has judged among what was made, and never as approved", () => {
    const { units } = tell(
      aRun("good", []),
      aRun("good", [], [], "rule"),
      aRun("good", [], [], "nobody_yet"),
      aRun("good", [], [], "nobody_yet"),
      aRun("good", [], [], "no_review"),
      aRun("scrap", [], [], "nobody_yet"),
    );
    expect(units).toEqual({ made: 5, approvedByPerson: 1, approvedByRule: 1, notJudgedYet: 2, noReview: 1 });
  });
});

describe("what is known of a try", () => {
  const told = (over: Partial<Parameters<typeof costOfTry>[0]>) => tell(aRun("good", [costOfTry({ billed: undefined, usage: [], told: true, ...over })])).making;

  it("is that it cost nothing, where it asked nobody", () => {
    expect(told({})).toEqual({ billed: 0, listPrice: 0, machine: null, tries: 1, unpriced: { billed: 0, listPrice: 0, machine: 1 } });
  });

  it("is what a subscription saved, beside what was paid", () => {
    const answers = [
      { authMode: "oauth", listPriceMillicents: 700 },
      { authMode: "none", listPriceMillicents: 0 },
    ] as const;
    expect(told({ usage: answers })).toMatchObject({ billed: 0, listPrice: 700, unpriced: { billed: 0, listPrice: 0 } });
    // What a key paid is in the ledger, and is not counted again.
    expect(told({ billed: 300, usage: [...answers, { authMode: "api_key", listPriceMillicents: 300 }] })).toMatchObject({ billed: 300, listPrice: 1_000, unpriced: { billed: 0, listPrice: 0 } });
    // So is what a service named that asks for neither a key nor a sign-in, such as a gateway.
    expect(told({ billed: 300, usage: [{ authMode: "none", listPriceMillicents: 300 }] })).toMatchObject({ billed: 300, listPrice: 300 });
  });

  it("is not a price that nobody named, and so not nothing", () => {
    expect(told({ usage: [{ authMode: "oauth", listPriceMillicents: null }] })).toMatchObject({ billed: 0, listPrice: null, unpriced: { billed: 0, listPrice: 1 } });
    expect(told({ usage: [{ authMode: "api_key", listPriceMillicents: null }] })).toMatchObject({ billed: null, listPrice: null, unpriced: { billed: 1, listPrice: 1 } });
    expect(told({ usage: [{ authMode: "unknown", listPriceMillicents: null }] })).toMatchObject({ billed: null, listPrice: null, unpriced: { billed: 1, listPrice: 1 } });
  });

  it("is at least what was named, and it still counts as one of which not all is known", () => {
    const partly = told({ billed: 40, usage: [{ authMode: "api_key", listPriceMillicents: 40 }, { authMode: "api_key", listPriceMillicents: null }] });
    expect(partly).toMatchObject({ billed: 40, listPrice: 40, tries: 1, unpriced: { billed: 1, listPrice: 1 } });
  });

  it("is nothing at all when its worker never said how it went, and only what the ledger holds when it was too old to say more", () => {
    expect(told({ told: false })).toMatchObject({ billed: null, listPrice: null, tries: 1, unpriced: { billed: 1, listPrice: 1 } });
    expect(told({ told: false, billed: 25 })).toMatchObject({ billed: 25, listPrice: 25, unpriced: { billed: 0, listPrice: 1 } });
  });

  it("does not make a step of a note, whose money counts", () => {
    const noted = tell(aRun("good", [costOfTry({ billed: undefined, usage: [], told: true }), costOfNote(500), costOfNote(-20)])).making;
    expect(noted).toMatchObject({ billed: 480, listPrice: 480, tries: 1, unpriced: { billed: 0, listPrice: 0 } });
  });
});

it("counts a run below another by what the one above came to, and what a good one did without as done again", () => {
  const ends: ReadonlyArray<Ending> = ["good", "replaced", "scrap", "stopped", "open"];
  expect(ends.map((own) => within("good", own))).toEqual(["good", "replaced", "replaced", "replaced", "open"]);
  for (const above of ends.slice(1)) expect(ends.map((own) => within(above, own))).toEqual(ends.map(() => above));

  const parts = { stands: paid(10), redone: paid(1) };
  const all = (ending: Ending) => tellEconomics(totalsOf({ ending, cost: parts, units: 1, approvedBy: "person" }), true);
  expect(all("replaced")).toMatchObject({ runs: { replaced: 1 }, units: { made: 0 }, making: { billed: 0 }, rework: { billed: 11, tries: 2 }, perUnit: null });
});
