import { DateTime } from "effect";
import { describe, expect, it } from "vitest";
import type { CalendarDays } from "../../platform/calendar";
import { asFarInto, fewestSteps, type Step, stepsOf, type StepUnit, stepUnitFor } from "./steps";

const HOUR = 3_600_000;
const at = (iso: string) => Date.parse(iso);

const cut = (from: string, to: string, unit: StepUnit, zone = "Europe/London") => stepsOf({ from, to }, unit, DateTime.zoneMakeNamedUnsafe(zone));
const text = (at: number) => new Date(at).toISOString().replace(":00.000Z", "Z");
/** When each step begins, and the last one ends. No two of them overlap or leave a gap. */
const texts = (steps: ReadonlyArray<Step>) => {
  for (const [index, { end }] of steps.slice(0, -1).entries()) expect(steps[index + 1]?.start).toBe(end);
  return [...steps.map(({ start }) => text(start)), ...steps.slice(-1).map(({ end }) => text(end))];
};
/** How long each step lasts, in hours. */
const lengths = (steps: ReadonlyArray<Step>) => steps.map(({ start, end }) => (end - start) / HOUR);

describe("the steps of a line", () => {
  it("are hours for one or two days, days for three months, weeks for a year and months after that", () => {
    expect([1, 2, 3, 92, 93, 366, 367].map(stepUnitFor)).toEqual(["hour", "hour", "day", "day", "week", "week", "month"]);
  });

  it("can be counted before they are cut, and are never fewer than that", () => {
    const year = { from: "2026-01-01", to: "2026-12-31" };
    expect(fewestSteps(year, "hour")).toBeCloseTo(8760);
    for (const unit of ["hour", "day", "week", "month"] as const) expect(cut(year.from, year.to, unit).length).toBeGreaterThanOrEqual(Math.floor(fewestSteps(year, unit)));
  });
});

describe("the hours of a day", () => {
  it("begin and end at midnight where the reader is", () => {
    const day = texts(cut("2026-12-23", "2026-12-23", "hour"));
    expect(day).toHaveLength(25);
    expect([...day.slice(0, 2), ...day.slice(-1)]).toEqual(["2026-12-23T00:00Z", "2026-12-23T01:00Z", "2026-12-24T00:00Z"]);
    // Half an hour and three quarters of one away from UTC.
    expect(texts(cut("2026-12-23", "2026-12-23", "hour", "Asia/Kolkata")).slice(0, 2)).toEqual(["2026-12-22T18:30Z", "2026-12-22T19:30Z"]);
    expect(texts(cut("2026-12-23", "2026-12-23", "hour", "Asia/Kathmandu")).at(-1)).toBe("2026-12-23T18:15Z");
  });

  it("are 23 or 25 when the clocks change, and each lasts an hour", () => {
    const [spring, autumn] = [cut("2026-03-29", "2026-03-29", "hour"), cut("2026-10-25", "2026-10-25", "hour")];
    expect([lengths(spring), lengths(autumn)]).toEqual([Array.from({ length: 23 }, () => 1), Array.from({ length: 25 }, () => 1)]);
    expect([texts(autumn)[0], texts(autumn).at(-1)]).toEqual(["2026-10-24T23:00Z", "2026-10-26T00:00Z"]);
  });

  it("begin at one o'clock on a day without a midnight", () => {
    const day = cut("2026-04-24", "2026-04-24", "hour", "Africa/Cairo");
    expect([texts(day)[0], texts(day).at(-1)]).toEqual(["2026-04-23T22:00Z", "2026-04-24T21:00Z"]);
    expect(day).toHaveLength(23);
  });

  it("end with half an hour where the clocks change by that, and begin again at the next midnight", () => {
    const days = cut("2026-04-05", "2026-04-06", "hour", "Australia/Lord_Howe");
    expect(lengths(days)).toEqual([...Array.from({ length: 24 }, () => 1), 0.5, ...Array.from({ length: 24 }, () => 1)]);
  });
});

describe("longer steps", () => {
  it("are days from midnight to midnight, also over a change of the clocks", () => {
    expect(texts(cut("2026-03-28", "2026-03-30", "day"))).toEqual(["2026-03-28T00:00Z", "2026-03-29T00:00Z", "2026-03-29T23:00Z", "2026-03-30T23:00Z"]);
    // Midnight is missing on the 24th, and only then.
    expect(texts(cut("2026-04-23", "2026-04-25", "day", "Africa/Cairo"))).toEqual(["2026-04-22T22:00Z", "2026-04-23T22:00Z", "2026-04-24T21:00Z", "2026-04-25T21:00Z"]);
  });

  it("are weeks that begin on Monday, the first and the last cut short by the days", () => {
    expect(texts(cut("2026-01-01", "2026-01-20", "week"))).toEqual(["2026-01-01T00:00Z", "2026-01-05T00:00Z", "2026-01-12T00:00Z", "2026-01-19T00:00Z", "2026-01-21T00:00Z"]);
  });

  it("are months of any length", () => {
    expect(texts(cut("2028-01-15", "2028-04-02", "month"))).toEqual(["2028-01-15T00:00Z", "2028-02-01T00:00Z", "2028-03-01T00:00Z", "2028-03-31T23:00Z", "2028-04-02T23:00Z"]);
  });
});

describe("the steps of the compared days", () => {
  /** The first day of each step, and the last day of all. */
  const days = (range: CalendarDays, compared: CalendarDays, unit: StepUnit) => {
    const steps = stepsOf(compared, unit, DateTime.zoneMakeNamedUnsafe("UTC"), range);
    return texts(steps).map((at) => at.slice(0, 10));
  };
  const december = { from: "2026-12-01", to: "2026-12-23" };

  it("are as many days as those of the week that they lie under", () => {
    // The range begins on a Tuesday, and these days on a Sunday.
    expect(texts(cut(december.from, december.to, "week")).map((at) => at.slice(0, 10))).toEqual(["2026-12-01", "2026-12-07", "2026-12-14", "2026-12-21", "2026-12-24"]);
    expect(days(december, { from: "2026-11-08", to: "2026-11-30" }, "week")).toEqual(["2026-11-08", "2026-11-14", "2026-11-21", "2026-11-28", "2026-12-01"]);
  });

  it("go on after the range where there are more of them, and end before it where there are fewer", () => {
    expect(days(december, { from: "2026-11-01", to: "2026-11-30" }, "week")).toEqual(["2026-11-01", "2026-11-07", "2026-11-14", "2026-11-21", "2026-11-24", "2026-11-30", "2026-12-01"]);
    expect(days(december, { from: "2026-11-01", to: "2026-11-10" }, "week")).toEqual(["2026-11-01", "2026-11-07", "2026-11-11"]);
  });

  it("are months where both begin on the same day of one, and else as many days", () => {
    expect(days({ from: "2028-02-10", to: "2028-04-30" }, { from: "2027-02-10", to: "2027-04-30" }, "month")).toEqual(["2027-02-10", "2027-03-01", "2027-04-01", "2027-05-01"]);
    // 22 days of October, all 30 of November and 23 of December.
    expect(days({ from: "2026-10-10", to: "2026-12-23" }, { from: "2026-07-27", to: "2026-10-09" }, "month")).toEqual(["2026-07-27", "2026-08-18", "2026-09-17", "2026-10-10"]);
  });
});

describe("as far into the compared days", () => {
  const [today, yesterday] = [cut("2026-12-23", "2026-12-23", "hour"), cut("2026-12-22", "2026-12-22", "hour")];

  it("is the same time of the day before", () => {
    expect(text(asFarInto(today, yesterday, at("2026-12-23T13:39:00Z")))).toBe("2026-12-22T13:39Z");
  });

  it("is as many days into them, wherever their weeks begin", () => {
    const [range, compared] = [{ from: "2026-12-01", to: "2026-12-23" }, { from: "2026-11-08", to: "2026-11-30" }];
    const zone = DateTime.zoneMakeNamedUnsafe("Europe/London");
    expect(text(asFarInto(stepsOf(range, "week", zone), stepsOf(compared, "week", zone, range), at("2026-12-23T13:39:00Z")))).toBe("2026-11-30T13:39Z");
  });

  it("is their end once the range is over, and their beginning before it began", () => {
    expect(asFarInto(today, yesterday, at("2027-01-01T00:00:00Z"))).toBe(at("2026-12-23T00:00:00Z"));
    expect(asFarInto(today, yesterday, at("2026-12-01T00:00:00Z"))).toBe(at("2026-12-22T00:00:00Z"));
  });

  it("is no further than their end when there are fewer of them", () => {
    const [december, november] = [cut("2026-12-01", "2026-12-31", "day"), cut("2026-11-01", "2026-11-30", "day")];
    expect(asFarInto(december, november, at("2026-12-31T12:00:00Z"))).toBe(at("2026-12-01T00:00:00Z"));
    expect(text(asFarInto(december, november, at("2026-12-30T12:00:00Z")))).toBe("2026-11-30T12:00Z");
    // The last hour of a day of 25 has none beside it in the day before.
    expect(asFarInto(cut("2026-10-25", "2026-10-25", "hour"), cut("2026-10-24", "2026-10-24", "hour"), at("2026-10-25T23:30:00Z"))).toBe(at("2026-10-24T23:00:00Z"));
  });
});
