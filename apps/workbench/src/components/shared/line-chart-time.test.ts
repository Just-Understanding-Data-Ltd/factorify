import { describe, expect, it } from "vitest";
import { timeAxis } from "./line-chart-time";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const period = (starts: ReadonlyArray<number>, end: number) => ({ steps: starts.map((start) => ({ start: new Date(start).toISOString() })), end: new Date(end).toISOString() });
/** So many steps of the same length, the first of them at an instant. */
const steps = (first: string, count: number, length: number) => {
  const start = Date.parse(first);
  return period(Array.from({ length: count }, (_, index) => start + index * length), start + count * length);
};
const periodOf = (days: ReadonlyArray<string>) => {
  const [end = 0, ...starts] = days.map((day) => Date.parse(`${day}T00:00:00Z`)).reverse();
  return period(starts.reverse(), end);
};
const LONDON = "Europe/London";
const labels = ({ ticks }: ReturnType<typeof timeAxis>) => ticks.map(({ at, text, minor }) => `${minor ? "(" : ""}${at} ${text}${minor ? ")" : ""}`);

describe("a day by its hours", () => {
  const today = { by: "hour", until: "2026-12-23T13:39:00Z", range: steps("2026-12-23T00:00:00Z", 24, HOUR), compared: steps("2026-12-22T00:00:00Z", 24, HOUR) } as const;
  const axis = timeAxis(today, LONDON);

  it("names each hour, and the two days that it is of", () => {
    expect(axis.steps).toHaveLength(24);
    expect(axis.steps[9]).toEqual({ title: "09:00 to 10:00", name: "Wed 23 Dec", compared: "Tue 22 Dec" });
    expect(axis.steps[23]?.title).toBe("23:00 to 24:00");
  });

  it("has a label at midnight, at noon and between, and fewer of them where there is little room", () => {
    expect(labels(axis)).toEqual(["0 00:00", "(3 03:00)", "6 06:00", "(9 09:00)", "12 12:00", "(15 15:00)", "18 18:00", "(21 21:00)", "24 24:00"]);
  });

  it("says that the hour under way is not over", () => {
    expect(axis.underWay).toBe(13);
    expect(axis.steps[13]?.title).toBe("13:00 to 14:00, so far");
    expect(timeAxis({ ...today, until: today.range.end }, LONDON).underWay).toBeNull();
  });

  it("goes by the clock of the reader, also half an hour off", () => {
    const kolkata = timeAxis({ by: "hour", until: "2026-12-23T18:30:00Z", range: steps("2026-12-22T18:30:00Z", 24, HOUR), compared: null }, "Asia/Kolkata");
    expect(kolkata.steps[9]).toEqual({ title: "09:00 to 10:00", name: "Wed 23 Dec", compared: null });
    expect(labels(kolkata)).toEqual(labels(axis));
  });

  it("skips the hour that a day in spring does not have, and says which hour it lies over", () => {
    const spring = timeAxis({ by: "hour", until: "2026-03-30T00:00:00Z", range: steps("2026-03-29T00:00:00Z", 23, HOUR), compared: steps("2026-03-28T00:00:00Z", 24, HOUR) }, LONDON);
    expect(spring.steps[0]).toEqual({ title: "00:00 to 01:00", name: "Sun 29 Mar", compared: "Sat 28 Mar" });
    expect(spring.steps[1]).toEqual({ title: "02:00 to 03:00", name: "Sun 29 Mar", compared: "Sat 28 Mar, 01:00 to 02:00" });
    expect(spring.steps[23]).toEqual({ title: null, name: null, compared: "Sat 28 Mar, 23:00 to 24:00" });
    expect(labels(spring).filter((label) => !label.startsWith("("))).toEqual(["0 00:00", "5 06:00", "11 12:00", "17 18:00", "23 24:00"]);
  });

  it("has the hour twice that a day in autumn has twice", () => {
    const autumn = timeAxis({ by: "hour", until: "2026-10-26T00:00:00Z", range: steps("2026-10-24T23:00:00Z", 25, HOUR), compared: null }, LONDON);
    expect(autumn.steps.slice(0, 4).map(({ title }) => title)).toEqual(["00:00 to 01:00", "01:00 to 02:00", "01:00 to 02:00 again", "02:00 to 03:00"]);
    expect(labels(autumn).filter((label) => !label.startsWith("("))).toEqual(["0 00:00", "7 06:00", "13 12:00", "19 18:00", "25 24:00"]);
  });

  it("has the date at the beginning of each of two days", () => {
    const two = timeAxis({ by: "hour", until: "2026-12-24T00:00:00Z", range: steps("2026-12-22T00:00:00Z", 48, HOUR), compared: steps("2026-12-20T00:00:00Z", 48, HOUR) }, LONDON);
    expect(labels(two)).toEqual(["0 Tue 22 Dec", "(12 12:00)", "24 Wed 23 Dec", "(36 12:00)"]);
    expect(two.steps[33]).toEqual({ title: "09:00 to 10:00", name: "Wed 23 Dec", compared: "Mon 21 Dec" });
  });
});

describe("longer ranges", () => {
  it("name each day of a week, in its middle, and every other one where there is little room", () => {
    const week = timeAxis({ by: "day", until: "2026-12-23T13:39:00Z", range: steps("2026-12-17T00:00:00Z", 7, DAY), compared: steps("2026-12-10T00:00:00Z", 7, DAY) }, LONDON);
    expect(labels(week).slice(0, 3)).toEqual(["0.5 Thu 17 Dec", "(1.5 Fri 18 Dec)", "2.5 Sat 19 Dec"]);
    expect(week.steps[0]).toEqual({ title: null, name: "Thu 17 Dec", compared: "Thu 10 Dec" });
    expect(week.steps[6]).toEqual({ title: null, name: "Wed 23 Dec, so far", compared: "Wed 16 Dec" });
  });

  it("name a day of each week of a month, without the weekday", () => {
    const month = timeAxis({ by: "day", until: "2026-12-24T00:00:00Z", range: steps("2026-11-24T00:00:00Z", 30, DAY), compared: null }, LONDON);
    expect(labels(month)).toEqual(["0.5 24 Nov", "(7.5 1 Dec)", "14.5 8 Dec", "(21.5 15 Dec)", "28.5 22 Dec"]);
  });

  it("go on as long as what they are compared with", () => {
    const february = timeAxis({ by: "day", until: "2026-03-01T00:00:00Z", range: steps("2026-02-01T00:00:00Z", 28, DAY), compared: steps("2026-01-01T00:00:00Z", 31, DAY) }, LONDON);
    expect(february.steps).toHaveLength(31);
    expect(february.steps[30]).toEqual({ title: null, name: null, compared: "Sat 31 Jan" });
  });

  it("say the year where there is more than one", () => {
    const year = timeAxis({ by: "day", until: "2026-12-23T13:39:00Z", range: steps("2026-12-17T00:00:00Z", 7, DAY), compared: steps("2025-12-17T00:00:00Z", 7, DAY) }, LONDON);
    expect(year.steps[0]).toEqual({ title: null, name: "Thu 17 Dec 2026", compared: "Wed 17 Dec 2025" });
  });

  it("name weeks by their first and last day, and months by their names", () => {
    const weeks = timeAxis({ by: "week", until: "2026-12-23T13:39:00Z", range: periodOf(["2026-12-07", "2026-12-14", "2026-12-21", "2026-12-24"]), compared: null }, LONDON);
    expect(weeks.steps.map(({ name }) => name)).toEqual(["7 to 13 Dec", "14 to 20 Dec", "21 to 23 Dec, so far"]);
    expect(labels(weeks)).toEqual(["0.5 7 Dec", "(1.5 14 Dec)", "2.5 21 Dec"]);
    const months = timeAxis({ by: "month", until: "2027-01-01T00:00:00Z", range: periodOf(["2026-10-10", "2026-11-01", "2026-12-01", "2027-01-01"]), compared: null }, LONDON);
    expect(months.steps.map(({ name }) => name)).toEqual(["10 to 31 Oct 2026", "November 2026", "December 2026"]);
    expect(labels(months)).toEqual(["0.5 Oct 2026", "(1.5 Nov 2026)", "2.5 Dec 2026"]);
  });
});
