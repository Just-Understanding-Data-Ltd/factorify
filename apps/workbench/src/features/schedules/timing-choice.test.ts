import { describe, expect, it } from "vitest";
import { cronOf, NEW_TIMING, repeating, type TimingChoice, timingOf, whatTimingLacks } from "./timing-choice";

const choice = (over: Partial<TimingChoice>): TimingChoice => ({ ...NEW_TIMING, ...over });

describe("when a schedule runs, as its form asks for it", () => {
  it("reads an expression as the simple choice that says the same", () => {
    const table: ReadonlyArray<readonly [string, Partial<TimingChoice>]> = [
      ["0 * * * *", { repeat: "hourly", minute: "0" }],
      ["25 */1 * * *", { repeat: "hourly", minute: "25" }],
      ["0 7 * * *", { repeat: "daily", time: "07:00" }],
      ["5 18 * * 0-6", { repeat: "custom" }],
      ["30 9 * * 1-5", { repeat: "weekdays", time: "09:30" }],
      ["30 9 * * MON-FRI", { repeat: "weekdays", time: "09:30" }],
      ["0 6 * * 1", { repeat: "weekly", time: "06:00", days: [1] }],
      ["0 6 * * 5,7", { repeat: "weekly", time: "06:00", days: [0, 5] }],
      ["15 0 31 * *", { repeat: "monthly", time: "00:15", monthDay: "31" }],
      ["0 0 7 * * *", { repeat: "daily", time: "07:00" }],
    ];
    for (const [expr, reads] of table) expect(timingOf(expr), expr).toEqual(choice({ ...reads, cronExpr: expr }));
  });

  it("leaves an expression that no simple choice can say as it is", () => {
    for (const expr of [
      "*/15 * * * *",
      "0 7,19 * * *",
      "0 7 1 * 1",
      "0 7 */2 * *",
      "0 7 1,15 * *",
      "0 7 1 1 *",
      "0 7 * 6 1-5",
      "30 0 7 * * *",
      " 0 9-17  * * 1-5 ",
      "every now and then",
      "",
    ]) {
      const read = timingOf(expr);
      expect([read.repeat, cronOf(read)], expr).toEqual(["custom", expr.trim() === "" ? undefined : expr]);
    }
  });

  it("says each simple choice as an expression", () => {
    expect(cronOf(choice({ repeat: "hourly", minute: "5" }))).toBe("5 * * * *");
    expect(cronOf(choice({ repeat: "daily", time: "18:05" }))).toBe("5 18 * * *");
    expect(cronOf(choice({ repeat: "weekdays", time: "07:00" }))).toBe("0 7 * * 1-5");
    expect(cronOf(choice({ repeat: "weekly", time: "07:00", days: [5, 0, 1] }))).toBe("0 7 * * 0,1,5");
    expect(cronOf(choice({ repeat: "monthly", time: "07:00", monthDay: "31" }))).toBe("0 7 31 * *");
  });

  it("says what a choice still lacks, and makes no expression of it", () => {
    const table: ReadonlyArray<readonly [Partial<TimingChoice>, string]> = [
      [{ repeat: "hourly", minute: "" }, "Give the minute as a whole number from 0 to 59"],
      [{ repeat: "hourly", minute: "60" }, "Give the minute as a whole number from 0 to 59"],
      [{ repeat: "hourly", minute: "1.5" }, "Give the minute as a whole number from 0 to 59"],
      [{ repeat: "daily", time: "" }, "Choose a time"],
      [{ repeat: "weekly", days: [] }, "Choose at least one day"],
      [{ repeat: "custom", cronExpr: "  " }, "Write a cron expression, such as 0 7 * * 1-5"],
    ];
    for (const [over, lacks] of table) expect([whatTimingLacks(choice(over)), cronOf(choice(over))]).toEqual([lacks, undefined]);
    for (const repeat of ["hourly", "daily", "weekdays", "weekly", "monthly", "custom"] as const) expect(whatTimingLacks(choice({ repeat }))).toBeUndefined();
  });

  it("turns a simple choice into the expression that says the same, and back", () => {
    const custom = repeating(choice({ repeat: "weekly", time: "09:30", days: [2, 4] }), "custom");
    expect(custom).toMatchObject({ repeat: "custom", cronExpr: "30 9 * * 2,4" });
    expect(repeating({ ...custom, cronExpr: "0 10 * * 3" }, "weekly")).toMatchObject({ repeat: "weekly", time: "10:00", days: [3] });
    // What cannot be read goes back to what was chosen before it was typed.
    expect(repeating({ ...custom, cronExpr: "*/7 * * * *" }, "weekly")).toMatchObject({ repeat: "weekly", time: "09:30", days: [2, 4] });
  });

  it("keeps the writing of a saved expression whose times nobody changed", () => {
    const saved = timingOf("30 9 * * MON-FRI");
    expect(repeating(saved, "custom").cronExpr).toBe("30 9 * * MON-FRI");
    expect(repeating({ ...saved, time: "10:00" }, "custom").cronExpr).toBe("0 10 * * 1-5");
    expect(cronOf(saved)).toBe("30 9 * * MON-FRI");
    expect(cronOf({ ...saved, time: "10:00" })).toBe("0 10 * * 1-5");
  });

  it("starts the days of a week from the weekdays when those were chosen", () => {
    expect(repeating(choice({ repeat: "weekdays" }), "weekly").days).toEqual([1, 2, 3, 4, 5]);
    expect(repeating(choice({ repeat: "daily" }), "weekly").days).toEqual([1]);
  });
});
