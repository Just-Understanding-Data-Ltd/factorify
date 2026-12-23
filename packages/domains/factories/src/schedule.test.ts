import { afterEach, describe, expect, it } from "vitest";
import { computeNextFireIso, computeUpcomingFireIsos, parseCronExpression } from "./schedule";

const originalTz = process.env.TZ;
afterEach(() => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

describe("computeNextFireIso", () => {
  // "UTC" was dropped before parsing, so the cron ran on the host's own clock: a 07:00 UTC
  // schedule fired at 12:00Z on a New York host and an hour early on a London host in summer.
  // @spec INV-DISPATCH-038
  it("fires UTC schedules on UTC whatever the host zone", () => {
    for (const hostZone of ["America/New_York", "Europe/London", "Asia/Kolkata"]) {
      process.env.TZ = hostZone;
      expect(computeNextFireIso("0 7 * * *", "UTC", new Date("2026-12-21T09:02:00Z"))).toBe("2026-12-22T07:00:00.000Z");
      expect(computeNextFireIso("0 7 * * *", "utc", new Date("2026-06-01T00:00:00Z"))).toBe("2026-06-01T07:00:00.000Z");
      expect(computeNextFireIso("0 7 * * *", undefined, new Date("2026-06-01T00:00:00Z"))).toBe("2026-06-01T07:00:00.000Z");
    }
  });

  // @spec INV-DISPATCH-038
  it("still honours a named zone", () => {
    process.env.TZ = "UTC";
    expect(computeNextFireIso("0 7 * * *", "Europe/London", new Date("2026-06-01T00:00:00Z"))).toBe("2026-06-01T06:00:00.000Z");
  });
});

describe("the days the clocks change, in London", () => {
  const slots = (cronExpr: string, from: string, count: number) => computeUpcomingFireIsos(cronExpr, "Europe/London", count, new Date(from));
  /** From 01:00 the clock goes to 02:00. */
  const spring = "2027-03-28";
  /** The hour from 01:00 to 02:00 comes twice: from 00:00 and from 01:00 UTC. */
  const autumn = "2027-10-31";

  // @spec INV-DISPATCH-039
  it("fires a slot in the missing hour once, after the change", () => {
    expect(slots("30 1 * * *", "2027-03-27T12:00:00Z", 2)).toEqual([`${spring}T01:30:00.000Z`, "2027-03-29T00:30:00.000Z"]);
  });

  // @spec INV-DISPATCH-039
  it("fires a schedule that names its hours once in the repeated hour, in its first pass", () => {
    for (const [cronExpr, minute] of [["30 1 * * *", "30"], ["0 1 * * *", "00"], ["0 1-23/2 * * *", "00"]] as const) {
      const [first, second] = slots(cronExpr, "2027-10-30T23:00:00Z", 2);
      expect(first, cronExpr).toBe(`${autumn}T00:${minute}:00.000Z`);
      expect(Date.parse(second ?? ""), cronExpr).toBeGreaterThan(Date.parse(`${autumn}T02:00:00Z`));
    }
  });

  // @spec INV-DISPATCH-039
  it("fires a schedule that runs in every hour in both passes", () => {
    for (const [cronExpr, minutes] of [["0 * * * *", 60], ["0 0-23 * * *", 60], ["*/15 * * * *", 15]] as const) {
      const times = slots(cronExpr, "2027-10-30T22:59:00Z", 20).map((slot) => Date.parse(slot));
      expect(times.slice(1).map((time, i) => (time - (times[i] ?? 0)) / 60_000), cronExpr).toEqual(Array.from({ length: 19 }, () => minutes));
    }
  });
});

describe("cron expressions", () => {
  it("validates cron expressions and computes timezone-aware upcoming fire times with Effect Cron", () => {
    expect(parseCronExpression("0 7 * * *", "Europe/London").ok).toBe(true);
    expect(parseCronExpression("not a cron").ok).toBe(false);

    const upcoming = computeUpcomingFireIsos(
      "*/15 * * * *",
      "UTC",
      3,
      new Date("2026-12-21T09:02:00.000Z"),
    );
    expect(upcoming).toEqual([
      "2026-12-21T09:15:00.000Z",
      "2026-12-21T09:30:00.000Z",
      "2026-12-21T09:45:00.000Z",
    ]);
  });
});
