/** Cuts days into the steps of a line: hours, days, weeks or months, as they are where the reader is. */
import { DateTime } from "effect";
import { type CalendarDays, countDays, daysAround, moveDay } from "../../platform/calendar";

export const STEP_UNITS = ["hour", "day", "week", "month"] as const;
export type StepUnit = (typeof STEP_UNITS)[number];
/** The steps that throughput is told in. */
export const THROUGHPUT_UNITS = ["hour", "day"] as const satisfies ReadonlyArray<StepUnit>;

/** The instants at which a step begins, and at which the next one does. */
export interface Step {
  readonly start: number;
  readonly end: number;
}

/** The steps that so many days are told in: enough of them for a line, and not so many that it is a blur. */
export const stepUnitFor = (days: number): StepUnit => (days <= 2 ? "hour" : days <= 92 ? "day" : days <= 366 ? "week" : "month");

const DAYS_IN_A_STEP: Readonly<Record<StepUnit, number>> = { hour: 1 / 24, day: 1, week: 7, month: 31 };

/** How many steps these days make at the least, which is known without cutting them. */
export const fewestSteps = (days: CalendarDays, unit: StepUnit): number => countDays(days) / DAYS_IN_A_STEP[unit];

const HOUR = 3_600_000;

/** When a day begins. It goes by the date, as the clocks may change at midnight: one day then begins at one o'clock, and the next at midnight again. */
const beginningOf = (day: string, timeZone: DateTime.TimeZone): number =>
  DateTime.toEpochMillis(DateTime.makeZonedUnsafe(day, { timeZone, adjustForTimeZone: true }));

/** The first day of each step. The first and the last week or month are cut short where the days do not begin or end with one. */
const firstDaysOf = ({ from, to }: CalendarDays, unit: StepUnit): ReadonlyArray<string> => {
  const days: Array<string> = [];
  for (let day = from; day <= to; day = moveDay(unit === "week" || unit === "month" ? daysAround(day, unit).to : day, { days: 1 })) days.push(day);
  return days;
};

/**
 * The first day of each step of the days that a range is compared with. A step has as many days as the one of the range
 * that it lies under, because three days would look like a bad week beside a whole one. Months lie under months.
 */
const firstDaysUnder = (range: CalendarDays, days: CalendarDays, unit: StepUnit): ReadonlyArray<string> => {
  const areAlike = unit === "month" ? range.from.slice(-2) === days.from.slice(-2) : unit !== "week";
  if (areAlike) return firstDaysOf(days, unit);
  const under = firstDaysOf(range, unit).map((day) => moveDay(days.from, { days: countDays({ from: range.from, to: day }) - 1 }));
  const rest = { from: moveDay(days.from, { days: countDays(range) }), to: days.to };
  return [...under.filter((day) => day <= days.to), ...firstDaysOf(rest, unit)];
};

/**
 * The steps of these days, in order, cut where those of a `range` are that they are compared with. The last hour of a
 * day is a short one where the clocks change by half of one.
 */
export const stepsOf = (days: CalendarDays, unit: StepUnit, timeZone: DateTime.TimeZone, range = days): ReadonlyArray<Step> => {
  const begins = [...firstDaysUnder(range, days, unit), moveDay(days.to, { days: 1 })].map((day) => beginningOf(day, timeZone));
  return begins.slice(1).flatMap((end, index) => {
    const start = begins[index] ?? end;
    if (unit !== "hour") return [{ start, end }];
    return Array.from({ length: Math.ceil((end - start) / HOUR) }, (_, hour) => ({ start: start + hour * HOUR, end: Math.min(start + (hour + 1) * HOUR, end) }));
  });
};

/**
 * The instant as far into the `compared` steps as `now` is into those of a range, so that a day that is not over can be
 * held against the same part of the day before.
 */
export const asFarInto = (range: ReadonlyArray<Step>, compared: ReadonlyArray<Step>, now: number): number => {
  const index = range.findIndex(({ end }) => now < end);
  const [under, beside] = [range[index], compared[index]];
  // The range is over, or it has come further than there are days to compare it with.
  if (under === undefined || beside === undefined) return compared.at(-1)?.end ?? now;
  return Math.min(beside.start + Math.max(now - under.start, 0), beside.end);
};
