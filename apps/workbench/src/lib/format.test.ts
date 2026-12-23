import { describe, expect, it } from "vitest";
import { fmtDuration, fmtFromNow, fmtUsd } from "./format";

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
  const now = Date.parse("2026-01-10T12:00:00Z");

  it("says how long ago it was, or how long it is until then", () => {
    const told = (ms: number) => fmtFromNow(new Date(now + ms).toISOString(), now);
    expect([-3 * DAY, -HOUR, -5 * MINUTE, -20_000, 0, 20_000, 90_000, 3 * HOUR, 2 * DAY].map(told)).toEqual([
      "3 days ago", "1 hour ago", "5 minutes ago", "just now", "just now", "in a moment", "in 1 minute", "in 3 hours", "in 2 days",
    ]);
  });

  it("is a dash without one, and the text itself when it names none", () => {
    expect([fmtFromNow(null, now), fmtFromNow("soon", now)]).toEqual(["-", "soon"]);
  });
});

describe("an amount of money", () => {
  it("has the decimals that say something", () => {
    expect([null, 0, 40, 994, 995, 1_000, 123_456, 500_000].map(fmtUsd)).toEqual(["Unlimited", "$0.00", "$0.0004", "$0.0099", "$0.01", "$0.01", "$1.23", "$5.00"]);
  });
});
