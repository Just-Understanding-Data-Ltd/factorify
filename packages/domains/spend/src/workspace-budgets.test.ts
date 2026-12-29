import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";
import { openTestDb } from "@factorify/testing/testing";
import { MAX_BUDGET_USD, MAX_CONCURRENT_RUNS, millicentsOf, usdOf, WorkspaceBudgetInputSchema } from "./api";
import { workspaceBudgets } from "./schema";
import { changeWorkspaceBudget, dollarsSaid, findWorkspaceBudget, isSpent, listWorkspaceBudgets, putWorkspaceBudget, readWorkspaceBudget, removeWorkspaceBudget, spentCapDetails, spentCapMessage, utcMonthOf } from "./workspace-budgets";

const AT = "2026-06-01T12:00:00.000Z";
const isBudget = Schema.is(WorkspaceBudgetInputSchema);

describe("the budget of a workspace", () => {
  it("is kept in thousandths of a cent, and told in dollars", () => {
    const { db } = openTestDb(workspaceBudgets);
    expect(readWorkspaceBudget(db, "north")).toBeUndefined();
    expect(putWorkspaceBudget(db, "north", { perRunUsdCap: 2.5, monthlyUsdCap: 100, maxConcurrentRuns: 3 }, AT)).toEqual({
      workspaceId: "north",
      perRunUsdCap: 2.5,
      monthlyUsdCap: 100,
      maxConcurrentRuns: 3,
      createdAt: AT,
      updatedAt: AT,
    });
    expect(findWorkspaceBudget(db, "north")).toMatchObject({ per_run_cap_millicents: 250_000, monthly_cap_millicents: 10_000_000, max_concurrent_runs: 3 });
    expect(readWorkspaceBudget(db, "south")).toBeUndefined();
  });

  it("are listed by name, every one that there is, also of a workspace that has no run yet, and no more than were asked for", () => {
    const { db } = openTestDb(workspaceBudgets);
    expect(listWorkspaceBudgets(db, 10)).toEqual({ budgets: [], totalCount: 0 });
    putWorkspaceBudget(db, "south", { monthlyUsdCap: 0 }, AT);
    putWorkspaceBudget(db, "north", { perRunUsdCap: 2.5, maxConcurrentRuns: 3 }, AT);
    putWorkspaceBudget(db, "east", { monthlyUsdCap: 12 }, AT);
    removeWorkspaceBudget(db, "east");
    expect(listWorkspaceBudgets(db, 10)).toEqual({
      budgets: [
        { workspaceId: "north", perRunUsdCap: 2.5, monthlyUsdCap: null, maxConcurrentRuns: 3, createdAt: AT, updatedAt: AT },
        { workspaceId: "south", perRunUsdCap: null, monthlyUsdCap: 0, maxConcurrentRuns: null, createdAt: AT, updatedAt: AT },
      ],
      totalCount: 2,
    });
    expect(listWorkspaceBudgets(db, 1)).toMatchObject({ budgets: [{ workspaceId: "north" }], totalCount: 2 });
  });

  it("takes the place of the one before: a limit that is left out, or null, is taken off", () => {
    const { db } = openTestDb(workspaceBudgets);
    putWorkspaceBudget(db, "north", { perRunUsdCap: 2.5, monthlyUsdCap: 100, maxConcurrentRuns: 3 }, AT);
    const later = "2026-06-02T00:00:00.000Z";
    expect(putWorkspaceBudget(db, "north", { monthlyUsdCap: 40, perRunUsdCap: null }, later)).toEqual({
      workspaceId: "north",
      perRunUsdCap: null,
      monthlyUsdCap: 40,
      maxConcurrentRuns: null,
      createdAt: AT,
      updatedAt: later,
    });
  });

  it("is changed in the limits that are named alone: the others stay, null takes one off, and a workspace without a budget gets one", () => {
    const { db } = openTestDb(workspaceBudgets);
    const later = "2026-06-02T08:00:00.000Z";
    expect(changeWorkspaceBudget(db, "north", { monthlyUsdCap: 5 }, AT)).toMatchObject({ perRunUsdCap: null, monthlyUsdCap: 5, maxConcurrentRuns: null, createdAt: AT });
    expect(changeWorkspaceBudget(db, "north", { perRunUsdCap: 0.5, maxConcurrentRuns: 2 }, later)).toMatchObject({ perRunUsdCap: 0.5, monthlyUsdCap: 5, maxConcurrentRuns: 2, createdAt: AT, updatedAt: later });
    expect(changeWorkspaceBudget(db, "north", { monthlyUsdCap: 12.5, perRunUsdCap: null }, later)).toMatchObject({ perRunUsdCap: null, monthlyUsdCap: 12.5, maxConcurrentRuns: 2 });
    // Another workspace is none of its business.
    expect(readWorkspaceBudget(db, "south")).toBeUndefined();
  });

  it("is not changed by a change that names nothing, or that would leave no limit: each says what to do instead", () => {
    const { db } = openTestDb(workspaceBudgets);
    putWorkspaceBudget(db, "north", { monthlyUsdCap: 5 }, AT);
    expect(changeWorkspaceBudget(db, "north", {}, AT)).toMatchObject({ code: "bad_request", message: "Name at least one of perRunUsdCap, monthlyUsdCap and maxConcurrentRuns to change" });
    const none = { code: "bad_request", message: 'That would leave workspace "north" without a limit. Take its budget off with workspaces.removeBudget instead' };
    expect(changeWorkspaceBudget(db, "north", { monthlyUsdCap: null }, AT)).toMatchObject(none);
    expect(changeWorkspaceBudget(db, "south", { maxConcurrentRuns: null }, AT)).toMatchObject({ ...none, message: none.message.replace("north", "south") });
    expect(changeWorkspaceBudget(db, "north", { perRunUsdCap: 0.000001 }, AT)).toMatchObject({ code: "bad_request" });
    expect(readWorkspaceBudget(db, "north")).toMatchObject({ perRunUsdCap: null, monthlyUsdCap: 5, maxConcurrentRuns: null });
    expect(readWorkspaceBudget(db, "south")).toBeUndefined();
  });

  it("is refused when it names no limit, and the one before stays: a budget without a limit is taken off by its own name", () => {
    const { db } = openTestDb(workspaceBudgets);
    putWorkspaceBudget(db, "north", { monthlyUsdCap: 5 }, AT);
    for (const none of [{}, { monthlyUsdCap: null }, { perRunUsdCap: null, monthlyUsdCap: null, maxConcurrentRuns: null }]) {
      expect(putWorkspaceBudget(db, "north", none, AT), JSON.stringify(none)).toMatchObject({
        code: "bad_request",
        message: "Name at least one of perRunUsdCap, monthlyUsdCap and maxConcurrentRuns. A budget without a limit is none: take it off with workspaces.removeBudget instead",
      });
    }
    expect(readWorkspaceBudget(db, "north")).toMatchObject({ monthlyUsdCap: 5 });
  });

  it("is refused with an amount too small to count, which would otherwise be kept as a cap of nothing", () => {
    const { db } = openTestDb(workspaceBudgets);
    for (const budget of [{ monthlyUsdCap: 0.000_004 }, { perRunUsdCap: 0.000_001, monthlyUsdCap: 5 }]) {
      expect(putWorkspaceBudget(db, "north", budget, AT), JSON.stringify(budget)).toMatchObject({ code: "bad_request" });
    }
    expect(putWorkspaceBudget(db, "north", { monthlyUsdCap: 0.000_004 }, AT)).toMatchObject({
      message: "0.000004 dollars is less than a thousandth of a cent, the least that is counted. Give 0 to let nothing be spent",
    });
    expect(readWorkspaceBudget(db, "north")).toBeUndefined();
    // Nothing at all is an amount, and so is the least that is counted.
    expect(putWorkspaceBudget(db, "north", { monthlyUsdCap: 0, perRunUsdCap: 0.000_01 }, AT)).toMatchObject({ monthlyUsdCap: 0, perRunUsdCap: 0.000_01 });
  });

  it("is taken off, which says whether there was one", () => {
    const { db } = openTestDb(workspaceBudgets);
    putWorkspaceBudget(db, "north", { monthlyUsdCap: 1 }, AT);
    expect(removeWorkspaceBudget(db, "north")).toBe(true);
    expect(removeWorkspaceBudget(db, "north")).toBe(false);
    expect(readWorkspaceBudget(db, "north")).toBeUndefined();
  });

  // A cap that is no amount would compare as false with everything, and so hold nothing back.
  it.each([
    [{ monthlyUsdCap: -1 }],
    [{ monthlyUsdCap: Number.NaN }],
    [{ monthlyUsdCap: Number.POSITIVE_INFINITY }],
    [{ monthlyUsdCap: Number.NEGATIVE_INFINITY }],
    [{ monthlyUsdCap: MAX_BUDGET_USD + 1 }],
    [{ monthlyUsdCap: "5" }],
    [{ perRunUsdCap: -0.01 }],
    [{ perRunUsdCap: Number.NaN }],
    [{ perRunUsdCap: Number.POSITIVE_INFINITY }],
    [{ maxConcurrentRuns: 0 }],
    [{ maxConcurrentRuns: -2 }],
    [{ maxConcurrentRuns: 1.5 }],
    [{ maxConcurrentRuns: Number.NaN }],
    [{ maxConcurrentRuns: Number.POSITIVE_INFINITY }],
    [{ maxConcurrentRuns: MAX_CONCURRENT_RUNS + 1 }],
  ])("is not %j", (budget) => {
    expect(isBudget(budget)).toBe(false);
  });

  it.each([[{}], [{ monthlyUsdCap: 0 }], [{ monthlyUsdCap: null, perRunUsdCap: 0.001, maxConcurrentRuns: 1 }], [{ monthlyUsdCap: MAX_BUDGET_USD, maxConcurrentRuns: MAX_CONCURRENT_RUNS }]])(
    "may be %j",
    (budget) => {
      expect(isBudget(budget)).toBe(true);
    },
  );

  it("counts whole thousandths of a cent, so that the largest budget is still exact", () => {
    expect(millicentsOf(0.1 + 0.2)).toBe(30_000);
    expect(millicentsOf(0.000_004)).toBe(0);
    expect(usdOf(millicentsOf(19.99))).toBe(19.99);
    expect(Number.isSafeInteger(millicentsOf(MAX_BUDGET_USD) * 2)).toBe(true);
  });
});

describe("the month that a budget counts", () => {
  it.each([
    ["2026-06-01T00:00:00.000Z", "2026-06-01T00:00:00.000Z", "2026-07-01T00:00:00.000Z"],
    ["2026-06-30T23:59:59.999Z", "2026-06-01T00:00:00.000Z", "2026-07-01T00:00:00.000Z"],
    // The last hours of a month in a zone west of UTC are the next month already, and the first hours east of it are still the old one.
    ["2026-06-30T20:00:00.000-05:00", "2026-07-01T00:00:00.000Z", "2026-08-01T00:00:00.000Z"],
    ["2026-07-01T05:00:00.000+09:00", "2026-06-01T00:00:00.000Z", "2026-07-01T00:00:00.000Z"],
    ["2026-12-31T23:59:59.999Z", "2026-12-01T00:00:00.000Z", "2027-01-01T00:00:00.000Z"],
    ["2028-02-29T12:00:00.000Z", "2028-02-01T00:00:00.000Z", "2028-03-01T00:00:00.000Z"],
  ])("is the calendar month of UTC: %s is in the one from %s", (at, start, end) => {
    expect(utcMonthOf(new Date(at))).toEqual({ start, end });
  });
});

describe("a cap that is used up", () => {
  it("is one of which as much was spent as it allows, so that one of nothing is used up from the start", () => {
    expect(isSpent({ capMillicents: 100, spentMillicents: 99 })).toBe(false);
    expect(isSpent({ capMillicents: 100, spentMillicents: 100 })).toBe(true);
    expect(isSpent({ capMillicents: 100, spentMillicents: 250 })).toBe(true);
    expect(isSpent({ capMillicents: 0, spentMillicents: 0 })).toBe(true);
  });

  it("is told in words and in numbers, with nothing left when more was spent than it allows", () => {
    const month = { cap: "monthly", capMillicents: 500_000, spentMillicents: 512_300 } as const;
    expect(spentCapMessage("north", month)).toBe(
      'Workspace "north" has spent $5.12 of its monthly budget of $5.00. Nothing more is started for it until the budget is raised or the next month (UTC) begins',
    );
    expect(spentCapDetails("north", month, utcMonthOf(new Date(AT)))).toEqual({
      workspaceId: "north",
      cap: "monthly",
      capUsd: 5,
      spentUsd: 5.123,
      remainingUsd: 0,
      periodStart: "2026-06-01T00:00:00.000Z",
      periodEnd: "2026-07-01T00:00:00.000Z",
    });
    expect(spentCapMessage("north", { cap: "per-run", capMillicents: 100_000, spentMillicents: 100_000 })).toContain('of the $1.00 that a run of workspace "north" may cost');
  });

  it("is not said to be lifted by a new month when it is a cap of nothing, nor said to be nothing when it is less than a cent", () => {
    expect(spentCapMessage("north", { cap: "monthly", capMillicents: 0, spentMillicents: 0 })).toBe('Workspace "north" has a monthly budget of $0.00, so nothing is started for it until the budget is raised');
    expect(spentCapMessage("north", { cap: "per-run", capMillicents: 0, spentMillicents: 0 })).toBe('A run of workspace "north" may cost $0.00, so none of its steps begins');
    expect(spentCapMessage("north", { cap: "monthly", capMillicents: 500, spentMillicents: 730 })).toBe(
      'Workspace "north" has spent $0.0073 of its monthly budget of $0.005. Nothing more is started for it until the budget is raised or the next month (UTC) begins',
    );
    expect([0, 1, 999, 1000, 123_456].map(dollarsSaid)).toEqual(["$0.00", "$0.00001", "$0.00999", "$0.01", "$1.23"]);
  });
});
