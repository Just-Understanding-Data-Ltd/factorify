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
  it("fires UTC schedules on UTC whatever the host zone", () => {
    for (const hostZone of ["America/New_York", "Europe/London", "Asia/Kolkata"]) {
      process.env.TZ = hostZone;
      expect(computeNextFireIso("0 7 * * *", "UTC", new Date("2026-12-21T09:02:00Z"))).toBe("2026-12-22T07:00:00.000Z");
      expect(computeNextFireIso("0 7 * * *", "utc", new Date("2026-06-01T00:00:00Z"))).toBe("2026-06-01T07:00:00.000Z");
      expect(computeNextFireIso("0 7 * * *", undefined, new Date("2026-06-01T00:00:00Z"))).toBe("2026-06-01T07:00:00.000Z");
    }
  });

  it("still honours a named zone", () => {
    process.env.TZ = "UTC";
    expect(computeNextFireIso("0 7 * * *", "Europe/London", new Date("2026-06-01T00:00:00Z"))).toBe("2026-06-01T06:00:00.000Z");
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
