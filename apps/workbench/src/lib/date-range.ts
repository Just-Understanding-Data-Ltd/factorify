/**
 * The days that a page shows: a usual range, which moves with the days, or days of one's own. The address says which,
 * and what they are compared with. A range holds both its first and its last day.
 */
import { DateTime, Schema } from "effect";
import { type CalendarDays, CalendarDaySchema, countDays, daysAround, moveDay } from "@factorify/application/control-plane/schemas";
import { optStr } from "./field-schemas";

/** What day it is in a time zone at an instant. */
export const dayIn = (at: number | string, timeZone: string): string => DateTime.formatIsoDate(DateTime.makeZonedUnsafe(at, { timeZone }));

const RANGE_NAMES = ["today", "yesterday", "this-week", "last-7-days", "last-week", "last-14-days", "this-month", "last-30-days", "last-month", "all-time"] as const;
const RangeNameSchema = Schema.Literals(RANGE_NAMES);
export type RangeName = typeof RangeNameSchema.Type;
const isRangeName = Schema.is(RangeNameSchema);

const TITLES: Readonly<Record<RangeName, string>> = {
  today: "Today",
  yesterday: "Yesterday",
  "this-week": "This week",
  "last-7-days": "Last 7 days",
  "last-week": "Last week",
  "last-14-days": "Last 14 days",
  "this-month": "This month",
  "last-30-days": "Last 30 days",
  "last-month": "Last month",
  "all-time": "All time",
};

/** The ranges that take one click, in the order in which they are offered. */
export const USUAL_RANGES = RANGE_NAMES.map((name) => ({ name, title: TITLES[name] }));

const lastDays = (count: number, today: string): CalendarDays => ({ from: moveDay(today, { days: 1 - count }), to: today });

/** The days of a usual range. A week or a month that is under way has its days to come too, so that the line can be laid over the one before. */
const daysOf = (name: Exclude<RangeName, "all-time">, today: string): CalendarDays => {
  switch (name) {
    case "today":
      return lastDays(1, today);
    case "yesterday":
      return lastDays(1, moveDay(today, { days: -1 }));
    case "this-week":
      return daysAround(today, "week");
    case "last-7-days":
      return lastDays(7, today);
    case "last-week":
      return daysAround(moveDay(today, { days: -7 }), "week");
    case "last-14-days":
      return lastDays(14, today);
    case "this-month":
      return daysAround(today, "month");
    case "last-30-days":
      return lastDays(30, today);
    case "last-month":
      return daysAround(moveDay(today, { months: -1 }), "month");
  }
};

/** What a range is held against: as many days `before` it, the same days a `year` ago, or nothing. */
const ComparisonSchema = Schema.Literals(["before", "year", "none"]);
export type Comparison = typeof ComparisonSchema.Type;

export const DateRange = Schema.Struct({
  /** The usual range it is, or null for days of one's own. */
  name: Schema.NullOr(RangeNameSchema),
  /** Null for all time, which begins with the first run: only the control plane knows when that was. */
  from: Schema.NullOr(Schema.String),
  to: Schema.String,
  compare: ComparisonSchema,
});
export type DateRange = typeof DateRange.Type;

/** What a page with a range keeps in its address. */
export const RANGE_URL_SEARCH_FIELDS = { range: optStr, from: optStr, to: optStr, compare: optStr } as const;

interface RangeSearch {
  readonly range?: string | undefined;
  readonly from?: string | undefined;
  readonly to?: string | undefined;
  readonly compare?: string | undefined;
}

/** No control plane was there before, so an earlier day is a slip of the keyboard. */
export const EARLIEST_DAY = "2000-01-01";

const isDay = Schema.is(CalendarDaySchema);
const earlier = (a: string, b: string): string => (a < b ? a : b);
const later = (a: string, b: string): string => (a > b ? a : b);

export const usualRange = (name: RangeName, compare: Comparison, today: string): DateRange =>
  name === "all-time" ? { name, from: null, to: today, compare } : { name, ...daysOf(name, today), compare };

/** The range that an address asks for. One that makes no sense opens today. */
export const readDateRange = ({ range, from, to, compare }: RangeSearch, today: string): DateRange => {
  const against = compare === "year" || compare === "none" ? compare : "before";
  if (isRangeName(range)) return usualRange(range, against, today);
  if (!isDay(from) || !isDay(to) || from > to || from > today || from < EARLIEST_DAY) return usualRange("today", against, today);
  return { name: null, from, to: earlier(to, today), compare: against };
};

/** What the address says of a range: nothing of what a page opens with. A null takes its key out. */
export const dateRangeSearch = ({ name, from, to, compare }: DateRange) => ({
  range: name === "today" ? null : name,
  from: name === null ? from : null,
  to: name === null ? to : null,
  compare: compare === "before" ? null : compare,
});

const monthNumber = (day: string): number => Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7));

/** How many whole months these days are, or null when they are not. */
const wholeMonths = ({ from, to }: CalendarDays): number | null =>
  from === daysAround(from, "month").from && to === daysAround(to, "month").to ? monthNumber(to) - monthNumber(from) + 1 : null;

/** As many days or whole months further on, or back. */
const shift = (days: CalendarDays, by: 1 | -1): CalendarDays => {
  const months = wholeMonths(days);
  if (months === null) {
    const length = { days: by * countDays(days) };
    return { from: moveDay(days.from, length), to: moveDay(days.to, length) };
  }
  const from = moveDay(days.from, { months: by * months });
  return { from, to: daysAround(moveDay(from, { months: months - 1 }), "month").to };
};

const yearAgo = (days: CalendarDays): CalendarDays => {
  const [from, to] = [moveDay(days.from, { years: -1 }), moveDay(days.to, { years: -1 })];
  return { from, to: wholeMonths(days) === null ? to : daysAround(to, "month").to };
};

/** The days that a range is compared with, or null for none. */
export const comparedDays = ({ from, to, compare }: DateRange): CalendarDays | null => {
  if (from === null || compare === "none") return null;
  return compare === "year" ? yearAgo({ from, to }) : shift({ from, to }, -1);
};

/** A range by the name that a usual one of the same days has, so that it moves with the days again. */
const found = (days: CalendarDays, compare: Comparison, today: string): DateRange => {
  const name = RANGE_NAMES.find((candidate) => {
    const usual = usualRange(candidate, compare, today);
    return usual.from === days.from && usual.to === days.to;
  });
  return { name: name ?? null, ...days, compare };
};

/** The range as long as this one that ends where it begins, or null when there is none. */
export const rangeBefore = ({ from, to, compare }: DateRange, today: string): DateRange | null => {
  const days = from === null ? null : shift({ from, to }, -1);
  return days === null || days.from < EARLIEST_DAY ? null : found(days, compare, today);
};

/** The range as long as this one that begins where it ends, or null when that leads past today. */
export const rangeAfter = ({ from, to, compare }: DateRange, today: string): DateRange | null => {
  if (from === null) return null;
  const range = found(shift({ from, to }, 1), compare, today);
  // This week and this month have days to come, and are not past today.
  return range.to <= today || range.name !== null ? range : null;
};

/** Whether today is one of its days, so that its numbers still change. */
export const isUnderWay = ({ to }: DateRange, today: string): boolean => to >= today;

/** The last day of a range that has begun. */
export const lastDayShown = ({ to }: DateRange, today: string): string => earlier(to, today);

/** The range with another first or last day, where there is one to choose. The other end moves along when the two would be the wrong way round. */
export const withDay = (range: DateRange, end: "from" | "to", day: string, today: string): DateRange => {
  const chosen = later(earlier(day, today), EARLIEST_DAY);
  const days = end === "from" ? { from: chosen, to: later(chosen, lastDayShown(range, today)) } : { from: earlier(range.from ?? chosen, chosen), to: chosen };
  return { name: null, ...days, compare: range.compare };
};

/** Says a day with these parts of it. */
export const dayFormat = (options: Intl.DateTimeFormatOptions) => {
  // Its parts are put together here, because their order and commas are not the same everywhere.
  const format = new Intl.DateTimeFormat("en-GB", { ...options, timeZone: "UTC" });
  return (day: string): string => format.formatToParts(DateTime.makeUnsafe(day).epochMilliseconds).filter(({ type }) => type !== "literal").map(({ value }) => value).join(" ");
};
const dayAlone = dayFormat({ day: "numeric" });
const dayAndMonth = dayFormat({ day: "numeric", month: "short" });
const dayMonthYear = dayFormat({ day: "numeric", month: "short", year: "numeric" });
const weekdayAndMonth = dayFormat({ weekday: "short", day: "numeric", month: "short" });
const weekdayMonthYear = dayFormat({ weekday: "short", day: "numeric", month: "short", year: "numeric" });
const monthAndYear = dayFormat({ month: "long", year: "numeric" });

/** "17 to 23 Dec 2026", or "Wed 23 Dec 2026" for one day. Without the `year` where it is plain which one it is. */
export const daysInWords = ({ from, to }: CalendarDays, { year = true }: { readonly year?: boolean } = {}): string => {
  if (from === to) return (year ? weekdayMonthYear : weekdayAndMonth)(to);
  if (from.slice(0, 4) !== to.slice(0, 4)) return `${dayMonthYear(from)} to ${dayMonthYear(to)}`;
  const first = from.slice(0, 7) === to.slice(0, 7) ? dayAlone(from) : dayAndMonth(from);
  return `${first} to ${(year ? dayMonthYear : dayAndMonth)(to)}`;
};

/** The name of the month that these days are, as in "December 2026", or else the days. */
export const monthInWords = (days: CalendarDays): string => (wholeMonths(days) === 1 ? monthAndYear(days.from) : daysInWords(days));

/** What a range is called, and its days until today where that does not say them. */
export const rangeInWords = (range: DateRange, today: string): { readonly title: string; readonly days: string | null } => {
  const { name, from } = range;
  if (from === null) return { title: TITLES["all-time"], days: null };
  const days = daysInWords({ from, to: lastDayShown(range, today) });
  if (name !== null) return { title: TITLES[name], days };
  return { title: monthInWords({ from, to: range.to }), days: null };
};

/** A range after what is counted in it, as in "Runs in the last 7 days". */
export const rangeInSentence = (range: DateRange): string => {
  const { name, from, to } = range;
  if (from === null) return "over all time";
  if (name !== null) return TITLES[name].replace(/^Last \d/, (last) => `in the ${last}`).toLowerCase();
  if (wholeMonths({ from, to }) === 1) return `in ${monthAndYear(from)}`;
  return `${from === to ? "on" : "from"} ${daysInWords({ from, to })}`;
};

/** What the compared days are called, as in "+12 from yesterday", or null when there are none. */
export const comparedInWords = ({ name, from, to, compare }: DateRange): string | null => {
  if (from === null || compare === "none") return null;
  if (compare === "year") return "a year ago";
  if (name === "today") return "yesterday";
  if (name === "this-week") return "last week";
  if (name === "this-month") return "last month";
  const days = { from, to };
  const [months, count] = [wholeMonths(days), countDays(days)];
  if (months !== null) return months === 1 ? "the month before" : `the ${months} months before`;
  if (count === 1) return "the day before";
  return name !== "last-7-days" && count === 7 && from === daysAround(from, "week").from ? "the week before" : `the ${count} days before`;
};
