/** Cuts days into the steps of a line: hours, days, weeks or months, as they are where the reader is. */
import { DateTime } from "effect";
import { type CalendarDays, countDays, daysAround, moveDay } from "../../platform/calendar";

export const STEP_UNITS = ["hour", "day", "week", "month"] as const;
export type StepUnit = (typeof STEP_UNITS)[number];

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

/**
 * The steps of these days, in order. The first and the last week or month are cut short where the days do not begin or
 * end with one, and so is the last hour of a day on which the clocks change by half of one.
 */
export const stepsOf = ({ from, to }: CalendarDays, unit: StepUnit, timeZone: DateTime.TimeZone): ReadonlyArray<Step> => {
  const steps: Array<Step> = [];
  const past = moveDay(to, { days: 1 });
  for (let day = from; day < past; ) {
    const after = moveDay(unit === "week" || unit === "month" ? daysAround(day, unit).to : day, { days: 1 });
    const next = after < past ? after : past;
    const [start, end] = [beginningOf(day, timeZone), beginningOf(next, timeZone)];
    if (unit === "hour") for (let hour = start; hour < end; hour += HOUR) steps.push({ start: hour, end: Math.min(hour + HOUR, end) });
    else steps.push({ start, end });
    day = next;
  }
  return steps;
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
