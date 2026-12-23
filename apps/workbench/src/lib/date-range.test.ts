import { describe, expect, it } from "vitest";
import {
  comparedDays,
  comparedInWords,
  type DateRange,
  dateRangeSearch,
  dayIn,
  daysInWords,
  isUnderWay,
  lastDayShown,
  rangeAfter,
  rangeBefore,
  rangeInSentence,
  rangeInWords,
  readDateRange,
  USUAL_RANGES,
  withDay,
} from "./date-range";

const WEDNESDAY = "2026-12-23";

const usual = (name: string, today = WEDNESDAY) => readDateRange({ range: name }, today);
const own = (from: string, to: string, today = WEDNESDAY) => readDateRange({ from, to }, today);
const ends = (days: { readonly from: string | null; readonly to: string } | null) => days && [days.from, days.to];

describe("today", () => {
  it("is the day that it is where the reader is", () => {
    const lateInLondon = Date.parse("2026-12-23T23:30:00Z");
    expect(["Europe/London", "Asia/Kolkata", "America/New_York", "Pacific/Kiritimati"].map((zone) => dayIn(lateInLondon, zone))).toEqual([
      "2026-12-23", "2026-12-24", "2026-12-23", "2026-12-24",
    ]);
    // A summer evening in London is a day further than in UTC.
    expect(dayIn(Date.parse("2026-07-01T23:30:00Z"), "Europe/London")).toBe("2026-07-02");
  });
});

describe("a usual range", () => {
  it("holds the days that its name says", () => {
    expect(Object.fromEntries(USUAL_RANGES.map(({ name }) => [name, ends(usual(name))]))).toEqual({
      today: ["2026-12-23", "2026-12-23"],
      yesterday: ["2026-12-22", "2026-12-22"],
      // A week or a month that is under way has its days to come as well.
      "this-week": ["2026-12-21", "2026-12-27"],
      "last-7-days": ["2026-12-17", "2026-12-23"],
      "last-week": ["2026-12-14", "2026-12-20"],
      "last-14-days": ["2026-12-10", "2026-12-23"],
      "this-month": ["2026-12-01", "2026-12-31"],
      "last-30-days": ["2026-11-24", "2026-12-23"],
      "last-month": ["2026-11-01", "2026-11-30"],
      // It begins with the first run, which only the control plane knows.
      "all-time": [null, "2026-12-23"],
    });
  });

  it("begins its weeks on Monday", () => {
    const weeks = (today: string) => [ends(usual("this-week", today)), ends(usual("last-week", today))];
    const both = [["2026-12-21", "2026-12-27"], ["2026-12-14", "2026-12-20"]];
    expect(weeks("2026-12-21")).toEqual(both);
    expect(weeks("2026-12-27")).toEqual(both);
  });

  it("goes over the ends of months and years, and knows 29 February", () => {
    expect(ends(usual("this-week", "2027-01-01"))).toEqual(["2026-12-28", "2027-01-03"]);
    expect(ends(usual("last-month", "2027-01-31"))).toEqual(["2026-12-01", "2026-12-31"]);
    expect(ends(usual("last-month", "2027-03-31"))).toEqual(["2027-02-01", "2027-02-28"]);
    expect(ends(usual("last-month", "2028-03-31"))).toEqual(["2028-02-01", "2028-02-29"]);
    expect(ends(usual("yesterday", "2028-03-01"))).toEqual(["2028-02-29", "2028-02-29"]);
  });

  it("moves with the days", () => {
    expect(ends(usual("last-7-days", "2026-12-24"))).toEqual(["2026-12-18", "2026-12-24"]);
  });
});

describe("the address", () => {
  const today = { name: "today", from: WEDNESDAY, to: WEDNESDAY, compare: "before" };

  it("says a usual range by its name, days of one's own by their dates, and what they are compared with", () => {
    expect(readDateRange({ range: "last-7-days", compare: "year" }, WEDNESDAY)).toEqual({ name: "last-7-days", from: "2026-12-17", to: WEDNESDAY, compare: "year" });
    expect(readDateRange({ from: "2026-12-01", to: "2026-12-15", compare: "none" }, WEDNESDAY)).toEqual({ name: null, from: "2026-12-01", to: "2026-12-15", compare: "none" });
  });

  it("opens today when it says nothing, or nothing that makes sense", () => {
    const senseless = [
      {},
      { range: "last-century" },
      { range: "toString" },
      { from: "2026-12-01" },
      { from: "2026-12-15", to: "2026-12-01" },
      { from: "2026-02-31", to: "2026-03-02" },
      { from: "1 Dec", to: "15 Dec" },
      // It has yet to begin, or no control plane can have been there.
      { from: "2026-12-24", to: "2026-12-25" },
      { from: "0001-01-01", to: "2026-12-15" },
    ];
    for (const search of senseless) expect(readDateRange(search, WEDNESDAY)).toEqual(today);
    expect(readDateRange({ compare: "before Christmas" }, WEDNESDAY)).toEqual(today);
  });

  it("leaves the days to come out of days of one's own", () => {
    expect(ends(own("2026-12-20", "2026-12-31"))).toEqual(["2026-12-20", WEDNESDAY]);
  });

  it("is short for what the page opens with, and reads as it was written", () => {
    expect(dateRangeSearch(usual("today"))).toEqual({ range: null, from: null, to: null, compare: null });
    const ranges = [usual("last-7-days"), usual("all-time"), own("2026-12-01", "2026-12-15"), ...(["none", "year"] as const).map((compare) => ({ ...usual("today"), compare }))];
    for (const range of ranges) {
      const { range: name, from, to, compare } = dateRangeSearch(range);
      expect(readDateRange({ range: name ?? undefined, from: from ?? undefined, to: to ?? undefined, compare: compare ?? undefined }, WEDNESDAY)).toEqual(range);
    }
    expect(dateRangeSearch(own("2026-12-01", "2026-12-15"))).toEqual({ range: null, from: "2026-12-01", to: "2026-12-15", compare: null });
  });
});

describe("the days that a range is compared with", () => {
  it("are as many days right before it", () => {
    expect(ends(comparedDays(usual("today")))).toEqual(["2026-12-22", "2026-12-22"]);
    expect(ends(comparedDays(usual("this-week")))).toEqual(["2026-12-14", "2026-12-20"]);
    expect(ends(comparedDays(usual("last-7-days")))).toEqual(["2026-12-10", "2026-12-16"]);
    expect(ends(comparedDays(own("2026-12-01", "2026-12-15")))).toEqual(["2026-11-16", "2026-11-30"]);
  });

  it("are the month before for a month, however long the two are, and as many months for several", () => {
    expect(ends(comparedDays(usual("this-month", "2026-12-31")))).toEqual(["2026-11-01", "2026-11-30"]);
    expect(ends(comparedDays(usual("last-month", "2027-03-31")))).toEqual(["2027-01-01", "2027-01-31"]);
    expect(ends(comparedDays(own("2026-07-01", "2026-09-30")))).toEqual(["2026-04-01", "2026-06-30"]);
    expect(ends(comparedDays(own("2025-01-01", "2025-12-31")))).toEqual(["2024-01-01", "2024-12-31"]);
    // From the first of the month until today is no whole month.
    expect(ends(comparedDays(own("2026-12-01", WEDNESDAY)))).toEqual(["2026-11-08", "2026-11-30"]);
  });

  it("are the same days a year ago when that was chosen, with a 28th for a 29 February", () => {
    const yearAgo = (range: DateRange) => ends(comparedDays({ ...range, compare: "year" }));
    expect(yearAgo(usual("last-7-days"))).toEqual(["2025-12-17", "2025-12-23"]);
    expect(yearAgo(own("2028-02-29", "2028-02-29", "2028-03-01"))).toEqual(["2027-02-28", "2027-02-28"]);
    expect(yearAgo(usual("last-month", "2028-03-05"))).toEqual(["2027-02-01", "2027-02-28"]);
    expect(yearAgo(usual("last-month", "2029-03-05"))).toEqual(["2028-02-01", "2028-02-29"]);
  });

  it("are none when nobody asked, and for all time, which nothing came before", () => {
    expect(comparedDays({ ...usual("today"), compare: "none" })).toBeNull();
    expect(comparedDays(usual("all-time"))).toBeNull();
  });
});

describe("one range back and forward", () => {
  const back = (range: DateRange) => rangeBefore(range, WEDNESDAY);
  const forward = (range: DateRange) => rangeAfter(range, WEDNESDAY);
  const told = (range: DateRange | null) => range && [range.name, range.from, range.to];

  it("goes a day by a day, a week by a week and a month by a month, and finds the name again", () => {
    expect(told(back(usual("today")))).toEqual(["yesterday", "2026-12-22", "2026-12-22"]);
    expect(told(back(usual("yesterday")))).toEqual([null, "2026-12-21", "2026-12-21"]);
    expect(told(forward(own("2026-12-21", "2026-12-21")))).toEqual(["yesterday", "2026-12-22", "2026-12-22"]);
    expect(told(back(usual("this-week")))).toEqual(["last-week", "2026-12-14", "2026-12-20"]);
    expect(told(forward(usual("last-week")))).toEqual(["this-week", "2026-12-21", "2026-12-27"]);
    expect(told(back(usual("last-month")))).toEqual([null, "2026-10-01", "2026-10-31"]);
    expect(told(forward(usual("last-month")))).toEqual(["this-month", "2026-12-01", "2026-12-31"]);
    expect(told(back(usual("last-7-days")))).toEqual([null, "2026-12-10", "2026-12-16"]);
    expect(told(forward(own("2026-12-10", "2026-12-16")))).toEqual(["last-7-days", "2026-12-17", "2026-12-23"]);
  });

  it("keeps what it is compared with", () => {
    expect(back({ ...usual("today"), compare: "year" })?.compare).toBe("year");
  });

  it("does not lead past today, nor anywhere from all time", () => {
    expect([usual("today"), usual("this-week"), usual("last-7-days"), usual("this-month"), own("2026-12-11", "2026-12-18"), usual("all-time")].map(forward)).toEqual([null, null, null, null, null, null]);
    expect(back(usual("all-time"))).toBeNull();
    expect(told(rangeBefore(own("2000-01-02", "2000-01-03"), WEDNESDAY))).toBeNull();
  });
});

describe("a day that is put in as the first or the last", () => {
  const put = (range: DateRange, end: "from" | "to", day: string) => ends(withDay(range, end, day, WEDNESDAY));
  const december = own("2026-12-01", "2026-12-15");

  it("moves that end, and the other one along when they would be the wrong way round", () => {
    expect(put(december, "from", "2026-12-10")).toEqual(["2026-12-10", "2026-12-15"]);
    expect(put(december, "from", "2026-12-18")).toEqual(["2026-12-18", "2026-12-18"]);
    expect(put(december, "to", "2026-12-20")).toEqual(["2026-12-01", "2026-12-20"]);
    expect(put(december, "to", "2026-11-20")).toEqual(["2026-11-20", "2026-11-20"]);
  });

  it("is today at the latest, and no earlier than a control plane can have been there", () => {
    expect(put(december, "to", "2027-01-05")).toEqual(["2026-12-01", WEDNESDAY]);
    expect(put(december, "from", "2027-01-05")).toEqual([WEDNESDAY, WEDNESDAY]);
    expect(put(december, "from", "0026-12-01")).toEqual(["2000-01-01", "2026-12-15"]);
  });

  it("makes days of one's own of a usual range, without the days to come", () => {
    expect(withDay(usual("this-month"), "from", "2026-12-05", WEDNESDAY)).toEqual({ name: null, from: "2026-12-05", to: WEDNESDAY, compare: "before" });
    expect(put(usual("all-time"), "from", "2026-12-05")).toEqual(["2026-12-05", WEDNESDAY]);
    expect(put(usual("all-time"), "to", "2026-12-05")).toEqual(["2026-12-05", "2026-12-05"]);
  });
});

describe("whether a range is under way", () => {
  it("is known by its last day", () => {
    expect(["today", "this-week", "this-month", "all-time", "yesterday", "last-week"].map((name) => isUnderWay(usual(name), WEDNESDAY))).toEqual([true, true, true, true, false, false]);
  });
});

describe("the words", () => {
  it("name the days as briefly as they can be told apart", () => {
    expect([
      daysInWords({ from: "2026-12-23", to: "2026-12-23" }),
      daysInWords({ from: "2026-12-17", to: "2026-12-23" }),
      daysInWords({ from: "2026-11-28", to: "2026-12-04" }),
      daysInWords({ from: "2025-12-28", to: "2026-01-03" }),
    ]).toEqual(["Wed 23 Dec 2026", "17 to 23 Dec 2026", "28 Nov to 4 Dec 2026", "28 Dec 2025 to 3 Jan 2026"]);
    expect([
      daysInWords({ from: "2026-12-23", to: "2026-12-23" }, { year: false }),
      daysInWords({ from: "2026-11-28", to: "2026-12-04" }, { year: false }),
      daysInWords({ from: "2025-12-28", to: "2026-01-03" }, { year: false }),
    ]).toEqual(["Wed 23 Dec", "28 Nov to 4 Dec", "28 Dec 2025 to 3 Jan 2026"]);
  });

  it("on the button are the name and the days until today, or the days alone", () => {
    const words = (range: DateRange) => rangeInWords(range, WEDNESDAY);
    expect(words(usual("today"))).toEqual({ title: "Today", days: "Wed 23 Dec 2026" });
    expect(words(usual("last-7-days"))).toEqual({ title: "Last 7 days", days: "17 to 23 Dec 2026" });
    expect(words(usual("this-month"))).toEqual({ title: "This month", days: "1 to 23 Dec 2026" });
    expect(words(usual("all-time"))).toEqual({ title: "All time", days: null });
    expect(words(own("2026-12-01", "2026-12-15"))).toEqual({ title: "1 to 15 Dec 2026", days: null });
    expect(words(own("2026-10-01", "2026-10-31"))).toEqual({ title: "October 2026", days: null });
    expect(lastDayShown(usual("this-month"), WEDNESDAY)).toBe(WEDNESDAY);
    expect(lastDayShown(usual("last-month"), WEDNESDAY)).toBe("2026-11-30");
  });

  it("go on after the name of what is counted", () => {
    const words = (range: DateRange) => rangeInSentence(range);
    expect(["today", "yesterday", "this-week", "last-7-days", "last-week", "last-30-days", "this-month", "last-month", "all-time"].map((name) => words(usual(name)))).toEqual([
      "today", "yesterday", "this week", "in the last 7 days", "last week", "in the last 30 days", "this month", "last month", "over all time",
    ]);
    expect(words(own("2026-12-16", "2026-12-16"))).toBe("on Wed 16 Dec 2026");
    expect(words(own("2026-12-01", "2026-12-15"))).toBe("from 1 to 15 Dec 2026");
    expect(words(own("2026-10-01", "2026-10-31"))).toBe("in October 2026");
  });

  it("say what a range is compared with", () => {
    const words = (range: DateRange) => comparedInWords(range);
    expect(["today", "yesterday", "this-week", "last-week", "last-7-days", "this-month", "last-month", "all-time"].map((name) => words(usual(name)))).toEqual([
      "yesterday", "the day before", "last week", "the week before", "the 7 days before", "last month", "the month before", null,
    ]);
    expect(words(own("2026-12-07", "2026-12-13"))).toBe("the week before");
    expect(words(own("2026-12-01", "2026-12-15"))).toBe("the 15 days before");
    expect(words(own("2026-07-01", "2026-09-30"))).toBe("the 3 months before");
    expect(words({ ...usual("last-7-days"), compare: "year" })).toBe("a year ago");
    expect(words({ ...usual("today"), compare: "none" })).toBeNull();
  });
});
