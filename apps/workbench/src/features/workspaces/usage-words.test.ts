import { describe, expect, it } from "vitest";
import { budget, usage } from "../../testing/fixtures";
import { dollars, limitsInWords, nextMonth, runningGauge, spendGauge, standingOf } from "./usage-words";

const acme = budget("acme", { monthlyUsdCap: 50, perRunUsdCap: 2, maxConcurrentRuns: 3 });
const spent = (spentUsd: number, over: Parameters<typeof usage>[1] = {}) => usage("acme", { budget: acme, spentUsd, remainingUsd: Math.max(0, 50 - spentUsd), exhausted: spentUsd >= 50, ...over });

describe("what a workspace has spent", () => {
  it("is said to the cent, and as finely as it is counted when it is less than one", () => {
    expect([0, 12.4, 1250.755, 0.0073, 0.00001].map(dollars)).toEqual(["$0.00", "$12.40", "$1,250.76", "$0.0073", "$0.00001"]);
  });

  it("fills a bar by its share of the monthly cap, which turns as the cap comes close and is reached", () => {
    expect(spendGauge(spent(0))).toEqual({ percent: 0, tone: "ok", text: "$0.00 of $50.00", said: "0% of the monthly budget is spent" });
    expect(spendGauge(spent(12.5))).toEqual({ percent: 25, tone: "ok", text: "$12.50 of $50.00", said: "25% of the monthly budget is spent" });
    expect(spendGauge(spent(39.99))).toMatchObject({ percent: 80, tone: "ok" });
    expect(spendGauge(spent(40))).toMatchObject({ percent: 80, tone: "near" });
    // What is nearly all of it does not read as all of it, and a little does not read as nothing.
    expect(spendGauge(spent(49.999))).toMatchObject({ percent: 99, tone: "near", said: "99% of the monthly budget is spent" });
    expect(spendGauge(spent(0.01))).toMatchObject({ percent: 1, tone: "ok" });
    expect(spendGauge(spent(50))).toEqual({ percent: 100, tone: "over", text: "$50.00 of $50.00", said: "100% of the monthly budget is spent" });
    // A step is billed after it ran, so more can be spent than the cap allows. The bar is full, and the words say by how much.
    expect(spendGauge(spent(124.2))).toEqual({ percent: 100, tone: "over", text: "$124.20 of $50.00", said: "248% of the monthly budget is spent" });
  });

  it("has no bar without a monthly cap, and a full one for a cap of nothing", () => {
    expect(spendGauge(usage("acme", { spentUsd: 3 }))).toBeUndefined();
    expect(spendGauge(usage("acme", { spentUsd: 3, budget: budget("acme", { monthlyUsdCap: null, maxConcurrentRuns: 2 }) }))).toBeUndefined();
    expect(spendGauge(usage("acme", { budget: budget("acme", { monthlyUsdCap: 0 }), exhausted: true, remainingUsd: 0 }))).toEqual({
      percent: 100, tone: "over", text: "$0.00 of $0.00", said: "The monthly budget is $0.00, so nothing may be spent",
    });
  });

  it("counts the runs that are running against how many may at once", () => {
    expect(runningGauge(spent(0, { runningRuns: 1, activeRuns: 4 }))).toEqual({ percent: 33, tone: "ok", text: "1 of 3 running", said: "1 of the 3 runs that may run at once is running" });
    expect(runningGauge(spent(0, { runningRuns: 3 }))).toEqual({ percent: 100, tone: "near", text: "3 of 3 running", said: "As many runs are running as may at once" });
    expect(runningGauge(usage("acme", { runningRuns: 7 }))).toBeUndefined();
  });

  it("names the day the next month begins, by the calendar of UTC", () => {
    expect(nextMonth(spent(0))).toBe("1 January");
    expect(nextMonth(usage("acme", { period: { start: "2026-02-01T00:00:00.000Z", end: "2026-03-01T00:00:00.000Z" } }))).toBe("1 March");
    expect(nextMonth(usage("acme", { period: { start: "", end: "soon" } }))).toBe("the next month");
  });
});

describe("what stands in the way of a workspace", () => {
  it("is nothing while it is within its budget, or has none", () => {
    expect(standingOf(usage("acme", { spentUsd: 900 }))).toBeUndefined();
    expect(standingOf(spent(12, { runningRuns: 2 }))).toBeUndefined();
  });

  it("is the month that is spent, with what is refused from then on and when that ends", () => {
    expect(standingOf(spent(51.2))).toEqual({
      badge: "Month spent",
      tone: "over",
      text: "It has spent $51.20 of its monthly budget of $50.00. Nothing more is started for it until the budget is raised or the next month (UTC) begins, on 1 January. Whatever would start a run for it is refused with 402 (budget_exceeded), and its queued runs wait.",
    });
  });

  it("is a cap of nothing, which no new month lifts", () => {
    const none = usage("acme", { budget: budget("acme", { monthlyUsdCap: 0 }), exhausted: true, remainingUsd: 0 });
    expect(standingOf(none)).toMatchObject({ badge: "Blocked", tone: "over" });
    expect(standingOf(none)?.text).toContain("Its monthly budget is $0.00, so nothing is started for it until the budget is raised.");
    expect(standingOf(none)?.text).not.toContain("next month");
    expect(standingOf(usage("acme", { budget: budget("acme", { monthlyUsdCap: null, perRunUsdCap: 0 }) }))).toMatchObject({ badge: "Blocked", tone: "over", text: "A run of it may cost $0.00, so none of its steps begins until that limit is raised or taken off." });
  });

  it("is the limit of runs at once, and a month that is nearly spent, which only warn", () => {
    expect(standingOf(spent(12, { runningRuns: 3 }))).toEqual({ badge: "At its limit", tone: "near", text: "As many of its runs are running as may at once. The others wait in their queues." });
    expect(standingOf(spent(44.5))).toEqual({ badge: "Nearly spent", tone: "near", text: "$5.50 is left of this month's budget. Once it is spent, nothing more is started for it." });
    // The month that is spent is said before anything that only warns.
    expect(standingOf(spent(60, { runningRuns: 3 }))).toMatchObject({ badge: "Month spent" });
  });

  it("says the limits of a budget in a few words", () => {
    expect(limitsInWords(acme)).toBe("$50.00 a month, $2.00 a run, 3 at once");
    expect(limitsInWords(budget("acme", { monthlyUsdCap: 0 }))).toBe("$0.00 a month");
    expect(limitsInWords(budget("acme", { monthlyUsdCap: null, maxConcurrentRuns: 1 }))).toBe("1 at once");
  });
});
