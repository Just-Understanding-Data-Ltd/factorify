import { describe, expect, it, vi } from "vitest";
import { fmtAgo, fmtDayAndTime, fmtDuration, fmtFromNow, fmtNumber, fmtUsd } from "./format";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe("a duration", () => {
  it("never says 60 seconds", () => {
    expect([null, 250, 59_940, 59_960, 61_000, 119_600].map(fmtDuration)).toEqual(["-", "250ms", "59.9s", "1m 0s", "1m 1s", "2m 0s"]);
  });

  it("is told in hours and days once it is that long", () => {
    expect([HOUR - 400, HOUR, 391 * MINUTE + 30_000, DAY, 2 * DAY + 5 * HOUR].map(fmtDuration)).toEqual(["1h 0m", "1h 0m", "6h 31m", "1d 0h", "2d 5h"]);
  });
});

describe("an instant told from now", () => {
  /** A Saturday, at noon. */
  const now = Date.parse("2026-01-10T12:00:00Z");
  const told = (ms: number) => fmtFromNow(new Date(now + ms).toISOString(), now);

  it("says how long ago it was in full units, as one tells an age", () => {
    expect([-3 * DAY, -2 * DAY + MINUTE, -HOUR, -5 * MINUTE, -20_000, 0].map(told)).toEqual(["3 days ago", "1 day ago", "1 hour ago", "5 minutes ago", "just now", "just now"]);
  });

  it("says how long it is until then by the nearest unit", () => {
    expect([20_000, 80_000, 100_000, 59 * MINUTE + 40_000, 3 * HOUR - 4 * MINUTE, 3 * HOUR + 4 * MINUTE, DAY - 20 * MINUTE].map(told)).toEqual([
      "in a moment", "in 1 minute", "in 2 minutes", "in 1 hour", "in 3 hours", "in 3 hours", "in 1 day",
    ]);
  });

  it("counts the days until then on the reader's calendar, so that they fit the day that is named beside them", () => {
    vi.stubEnv("TZ", "Europe/London");
    const until = (iso: string) => fmtFromNow(iso, Date.parse("2026-12-23T16:04:00Z"));
    // A Wednesday afternoon, and the Friday after it, in its first hour and as late as now.
    expect([until("2026-12-25T01:00:00Z"), until("2026-12-25T16:00:00Z"), until("2027-01-01T03:00:00Z")]).toEqual(["in 2 days", "in 2 days", "in 9 days"]);
    expect(fmtFromNow("2026-12-23T23:58:00Z", Date.parse("2026-12-23T00:02:00Z"))).toBe("in 1 day");
  });

  // The clock of a page goes on every so many seconds, and the server that says when it was has its own.
  it("never tells what has happened as if it were to come", () => {
    const ago = (ms: number) => fmtAgo(new Date(now + ms).toISOString(), now);
    expect([20_000, 3 * MINUTE, 0, -5 * MINUTE].map(ago)).toEqual(["just now", "just now", "just now", "5 minutes ago"]);
    expect([fmtAgo(null, now), fmtAgo("soon", now)]).toEqual(["-", "soon"]);
  });

  it("is a dash without one, and the text itself when it names none", () => {
    expect([fmtFromNow(null, now), fmtFromNow("soon", now)]).toEqual(["-", "soon"]);
  });
});

describe("a day and a time", () => {
  /** A Wednesday, at noon in London and one in the morning of Thursday in Auckland. */
  const now = Date.parse("2026-12-23T12:00:00Z");

  it("names the days around now, then the weekday, and then the date", () => {
    vi.stubEnv("TZ", "Europe/London");
    const told = (iso: string) => fmtDayAndTime(iso, now, "Europe/London");
    expect(told("2026-12-23T19:00:00Z")).toBe("today at 19:00");
    expect(told("2026-12-23T00:00:00Z")).toBe("today at 00:00");
    expect(told("2026-12-24T07:05:00Z")).toBe("tomorrow at 07:05");
    expect(told("2026-12-22T23:59:00Z")).toBe("yesterday at 23:59");
    expect(told("2026-12-25T07:00:00Z")).toBe("Friday at 07:00");
    expect(told("2026-12-29T07:00:00Z")).toBe("Tuesday at 07:00");
    expect(told("2026-12-21T07:00:00Z")).toBe("Monday at 07:00");
    // A week away has the name of today, or of the day it is told on.
    expect(told("2026-12-30T07:00:00Z")).toBe("Wed 30 December at 07:00");
    expect(told("2026-12-16T07:00:00Z")).toBe("Wed 16 December at 07:00");
    expect(told("2027-01-04T07:00:00Z")).toBe("Mon 4 January at 07:00");
    expect(told("2028-02-29T07:00:00Z")).toBe("Tue 29 February 2028 at 07:00");
  });

  it("goes by the clock and the calendar of its zone", () => {
    vi.stubEnv("TZ", "Pacific/Auckland");
    expect(fmtDayAndTime("2026-12-23T12:30:00Z", now, "Pacific/Auckland")).toBe("today at 01:30");
    expect(fmtDayAndTime("2026-12-23T10:30:00Z", now, "Pacific/Auckland")).toBe("yesterday at 23:30");
    vi.stubEnv("TZ", "Europe/London");
    expect(fmtDayAndTime("2026-12-23T12:30:00Z", now, "America/New_York")).toBe("today at 07:30");
    // Seven in the morning in London is six o'clock in UTC once the clocks have changed.
    expect(fmtDayAndTime("2027-06-01T06:00:00Z", Date.parse("2027-06-01T05:00:00Z"), "Europe/London")).toBe("today at 07:00");
    // The day on which the clocks change has 23 hours, and the one after it is still tomorrow.
    expect(fmtDayAndTime("2027-03-28T23:30:00Z", Date.parse("2027-03-28T00:30:00Z"), "Europe/London")).toBe("tomorrow at 00:30");
  });

  it("names no today where it is another day than where the reader is", () => {
    vi.stubEnv("TZ", "Europe/London");
    const there = (iso: string) => fmtDayAndTime(iso, now, "Pacific/Auckland");
    expect(["2026-12-23T10:30:00Z", "2026-12-23T12:30:00Z", "2026-12-24T12:30:00Z"].map(there)).toEqual(["Wednesday at 23:30", "Thursday at 01:30", "Friday at 01:30"]);
  });

  it("goes by the reader's own clock without a zone, and with one that nobody knows", () => {
    vi.stubEnv("TZ", "Asia/Tokyo");
    expect(fmtDayAndTime("2026-12-23T19:00:00Z", now)).toBe("tomorrow at 04:00");
    expect(fmtDayAndTime("2026-12-23T19:00:00Z", now, "Mars/Olympus")).toBe("tomorrow at 04:00");
    expect(fmtDayAndTime("soon", now)).toBe("soon");
  });
});

describe("a number", () => {
  it("has a comma for each thousand, and one decimal where there is one", () => {
    expect([12, 1284, 86.44, 86].map(fmtNumber)).toEqual(["12", "1,284", "86.4", "86"]);
  });
});

describe("an amount of money", () => {
  it("has the decimals that say something", () => {
    expect([null, 0, 40, 994, 995, 1_000, 123_456, 500_000, 123_456_789].map(fmtUsd)).toEqual(["Unlimited", "$0.00", "$0.0004", "$0.0099", "$0.01", "$0.01", "$1.23", "$5.00", "$1,234.57"]);
  });
});
