import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { CalendarDaySchema, countDays, daysAround, moveDay } from "./calendar";

describe("a day of the calendar", () => {
  it("is one that exists, written in full and without a time", () => {
    const isDay = Schema.is(CalendarDaySchema);
    expect(["2026-12-17", "2028-02-29"].map(isDay)).toEqual([true, true]);
    expect(["2026-02-29", "2026-02-31", "2026-13-01", "2026-2-3", "2026-12-17T00:00", "17 Dec 2026", ""].map(isDay)).toEqual([false, false, false, false, false, false, false]);
  });

  it("moves over the ends of months, to their last day when they are too short", () => {
    expect([moveDay("2026-12-31", { days: 1 }), moveDay("2026-03-31", { months: -1 }), moveDay("2028-02-29", { years: -1 })]).toEqual(["2027-01-01", "2026-02-28", "2027-02-28"]);
  });

  it("is in a week that begins on Monday, and in a month", () => {
    for (const day of ["2026-12-21", "2026-12-27"]) expect(daysAround(day, "week")).toEqual({ from: "2026-12-21", to: "2026-12-27" });
    expect(daysAround("2028-02-10", "month")).toEqual({ from: "2028-02-01", to: "2028-02-29" });
  });

  it("counts with both ends", () => {
    expect([countDays({ from: "2026-12-17", to: "2026-12-17" }), countDays({ from: "2027-12-31", to: "2028-12-31" })]).toEqual([1, 367]);
  });
});
