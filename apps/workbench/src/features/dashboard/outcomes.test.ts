import { describe, expect, it } from "vitest";
import { readDateRange } from "../../lib/date-range";
import type { OutcomesData } from "../../lib/types";
import { outcomes, outcomesOfDay } from "../../testing/fixtures";
import { outcomesInWords } from "./outcomes";

const TODAY = "2026-12-23";

const told = (over: Partial<OutcomesData> = {}, search: Parameters<typeof readDateRange>[0] = {}) =>
  outcomesInWords({ outcomes: { ...outcomes, ...over }, range: readDateRange(search, TODAY), today: TODAY, timeZone: "Europe/London" });
const changes = (over: Partial<OutcomesData>, search?: Parameters<typeof told>[1]) => told(over, search).figures.map(({ change }) => change?.words ?? null);

describe("the figures", () => {
  it("say how much came of the runs, and how that differs from the day before", () => {
    expect(told().figures).toEqual([
      { label: "Runs finished", value: "12", change: { words: "+1 from yesterday", tone: "plain" } },
      { label: "Passed", value: "9", change: { words: "-1 from yesterday", tone: "bad" } },
      { label: "Did not pass", value: "3", change: { words: "+2 from yesterday", tone: "bad" } },
      { label: "Share that passed", value: "75%", change: { words: "-16 points from yesterday", tone: "bad" } },
      { label: "Average score", value: "86.4", change: { words: "+1.2 from yesterday", tone: "good" } },
      { label: "Money spent", value: "$4.20", change: { words: "+$0.30 from yesterday", tone: "plain" } },
    ]);
  });

  it("are good where fewer runs failed, and plain where nothing changed", () => {
    const { passed, failed, scores, spentMillicents } = outcomes.range;
    const same = { ...outcomes.range, passed, scores, spentMillicents };
    expect(told({ compared: { ...same, failed } }).figures.map(({ change }) => change)).toEqual(Array.from({ length: 6 }, () => ({ words: "Same as yesterday", tone: "plain" })));
    expect(told({ compared: { ...same, failed: 8 } }).figures[2]?.change).toEqual({ words: "-5 from yesterday", tone: "good" });
    expect(told({ range: { ...same, passed: 91, failed: 9 }, compared: { ...same, passed: 9, failed: 1 } }).figures[3]?.change?.words).toBe("+1 point from yesterday");
  });

  it("name in a word what they are held against, which the line above them says in full", () => {
    const inFull = (range: string, compare?: string) => {
      const { about, figures } = told({ by: "day" }, { range, compare });
      return [about, figures[0]?.change?.words];
    };
    expect(inFull("last-7-days")).toEqual(["Compared with the 7 days before, by this time", "+1 from before"]);
    expect(inFull("this-month")).toEqual(["Compared with last month, by this time", "+1 from last month"]);
    expect(inFull("last-7-days", "year")).toEqual(["Compared with a year ago, by this time", "+1 from a year ago"]);
  });

  it("say nothing of a change where there was nothing before, or nothing to compare with", () => {
    const none = Array.from({ length: 6 }, () => null);
    expect(changes({ compared: outcomesOfDay("2026-12-22", {}) })).toEqual(none);
    expect(changes({ compared: null }, { compare: "none" })).toEqual(none);
    // Runs that nobody scored have no average to differ from.
    expect(changes({ compared: outcomesOfDay("2026-12-22", { passed: 1 }, { 1: { passed: 1 } }) })).toEqual(["+11 from yesterday", "+8 from yesterday", "+3 from yesterday", "-25 points from yesterday", null, "+$4.20 from yesterday"]);
  });

  it("never say that all runs passed, or none, when nearly all or hardly any did", () => {
    const share = (passed: number, failed: number) => told({ range: { ...outcomes.range, passed, failed } }).figures[3]?.value;
    expect([share(199, 1), share(1, 299), share(200, 0), share(0, 300), share(2, 1)]).toEqual(["99%", "1%", "100%", "0%", "67%"]);
  });

  it("have a dash for what cannot be known without a run", () => {
    expect(told({ range: outcomesOfDay(TODAY, {}) }).figures.map(({ value }) => value)).toEqual(["0", "0", "0", "-", "-", "$0.00"]);
  });

  it("are held against the same part of what came before while the range is not over", () => {
    expect(told().about).toBe("Compared with yesterday, by this time");
    expect(told({ until: outcomes.range.end }, { range: "yesterday" }).about).toBe("Compared with the day before");
    expect(told({ compared: null }, { compare: "none" }).about).toBeNull();
  });

  it("say so where there is nothing to hold them against, and the charts then leave it out", () => {
    const nothing = outcomesOfDay("2026-12-22", {});
    const without = told({ compared: nothing });
    expect(without.about).toBe("Nothing from yesterday to compare with");
    expect([without.runs, without.scores].map(({ compared, lines }) => [compared, lines[0]?.compared])).toEqual([[null, []], [null, []]]);
    expect(without.runs.steps[9]?.compared).toBeNull();
    // Yesterday was still quiet at this time, and its line shows what came later.
    const later = told({ compared: { ...nothing, steps: outcomes.compared?.steps ?? [] } });
    expect(later.about).toBe("Nothing from yesterday to compare with yet");
    expect(later.runs).toMatchObject({ compared: "Yesterday" });
    expect(later.runs.lines[0]?.compared[20]).toBe(6);
  });
});

describe("the chart of runs", () => {
  it("counts both ends of a run until now, over the whole day before", () => {
    const { runs } = told();
    expect(runs).toMatchObject({ title: "Runs finished today, by the hour", range: "Today", compared: "Yesterday", underWay: 3, empty: null, mark: null, ends: { from: 0, to: null } });
    expect(runs.lines.map(({ name, colour }) => [name, colour])).toEqual([["Passed", "good"], ["Did not pass", "bad"]]);
    expect(runs.lines[0]?.values.slice(0, 6)).toEqual([5, 3, 0, 1, null, null]);
    expect(runs.lines[1]?.values.slice(0, 4)).toEqual([3, 0, 0, 0]);
    expect(runs.lines[0]?.compared[20]).toBe(6);
    expect(runs.lines[1]?.compared[20]).toBe(2);
    expect(runs.steps[20]).toEqual({ title: "20:00 to 21:00", name: "Wed 23 Dec", compared: "Tue 22 Dec" });
  });

  it("says when there is no run yet, or that there was none", () => {
    const nothing = { range: outcomesOfDay(TODAY, {}) };
    expect(told(nothing).runs.empty).toBe("No runs finished yet today");
    expect(told({ ...nothing, until: outcomes.range.end }, { range: "yesterday" }).runs.empty).toBe("No runs finished yesterday");
    expect(told(nothing, { range: "all-time" }).runs.empty).toBe("No runs finished yet");
  });

  it("is named after the range and its steps", () => {
    expect(told({ by: "day" }, { range: "last-7-days" }).runs.title).toBe("Runs finished in the last 7 days, by the day");
    expect(told({ by: "week" }, { range: "all-time" }).runs.title).toBe("Runs finished over all time, by the week");
  });
});

describe("the chart of scores", () => {
  it("has the average of each hour that had a score, and a gap where there was none", () => {
    const { scores } = told();
    expect(scores).toMatchObject({ title: "Scores today, by the hour", empty: null, mark: { name: "Pass mark 85", values: [85] }, ends: { from: null, to: 100 } });
    expect(scores.lines).toHaveLength(1);
    expect(scores.lines[0]?.values.slice(0, 5)).toEqual([84.2, 92, null, null, null]);
    expect(scores.lines[0]?.compared[20]).toBe(88);
  });

  it("tells how far apart the scores of an hour were, and how many there were", () => {
    const [spread, count] = told().scores.details;
    expect([spread?.name, spread?.values.slice(0, 3), spread?.compared[20]]).toEqual(["Low to high", ["61 to 97", "92", null], "80 to 95"]);
    expect([count?.name, count?.values.slice(0, 3)]).toEqual(["Scores given", ["8", "1", null]]);
  });

  it("has the lowest and the highest pass mark of factories that do not have the same", () => {
    expect(told({ passMarks: [80, 82.5, 85] }).scores.mark).toEqual({ name: "Pass marks 80 to 85", values: [80, 85] });
    expect(told({ passMarks: [] }).scores.mark).toBeNull();
  });

  it("says when nothing was scored", () => {
    expect(told({ range: outcomesOfDay(TODAY, { passed: 2 }) }).scores.empty).toBe("No scores yet today");
  });
});
