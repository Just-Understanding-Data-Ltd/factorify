/** When a schedule runs, as its form asks for it: how often first, and then only what that needs. */
import { parseCronExpression } from "@factorify/application/control-plane/schemas";
import { Schema } from "effect";
import { clockTime } from "@wb/lib/format";

/** `custom` is an expression that the person writes. */
export const RepeatSchema = Schema.Literals(["hourly", "daily", "weekdays", "weekly", "monthly", "custom"]);
export type Repeat = typeof RepeatSchema.Type;

/** What was filled in, of every way to repeat, so that going to another way and back loses nothing. */
export const TimingChoiceSchema = Schema.Struct({
  repeat: RepeatSchema,
  /** The minute of the hour, as it was typed. */
  minute: Schema.String,
  /** 07:00, or empty. */
  time: Schema.String,
  /** From Sunday, which is 0. */
  days: Schema.Array(Schema.Number),
  monthDay: Schema.String,
  /** What was saved, or typed. */
  cronExpr: Schema.String,
});
export type TimingChoice = typeof TimingChoiceSchema.Type;

export const NEW_TIMING: TimingChoice = { repeat: "daily", minute: "0", time: "07:00", days: [1], monthDay: "1", cronExpr: "0 7 * * *" };

const WEEKDAYS = [1, 2, 3, 4, 5];
const ascending = (values: Iterable<number>): ReadonlyArray<number> => [...values].sort((a, b) => a - b);

/** The parts of a simple choice that an expression says, or undefined when no simple choice can. */
const simpleIn = (cronExpr: string): Partial<TimingChoice> | undefined => {
  const parsed = parseCronExpression(cronExpr);
  if (!parsed.ok) return undefined;
  const { seconds, minutes, hours, days, months, weekdays } = parsed.cron;
  const [minute] = minutes;
  const [hour] = hours;
  // A part that takes everything has no values.
  if (minute === undefined || minutes.size !== 1 || months.size > 0 || seconds.size !== 1 || !seconds.has(0)) return undefined;
  if (hours.size % 24 === 0) return days.size === 0 && weekdays.size === 0 ? { repeat: "hourly", minute: String(minute) } : undefined;
  if (hour === undefined || hours.size !== 1) return undefined;
  const time = clockTime(hour, minute);
  const [monthDay] = days;
  if (monthDay !== undefined) return days.size === 1 && weekdays.size === 0 ? { repeat: "monthly", time, monthDay: String(monthDay) } : undefined;
  if (weekdays.size === 0) return { repeat: "daily", time };
  if (weekdays.size === 7) return undefined;
  const onWeekdays = weekdays.size === WEEKDAYS.length && WEEKDAYS.every((day) => weekdays.has(day));
  return onWeekdays ? { repeat: "weekdays", time } : { repeat: "weekly", time, days: ascending(weekdays) };
};

/** An expression as the form shows it. One that no simple choice can say is custom, and stays as it is written. */
export const timingOf = (cronExpr: string): TimingChoice => ({ ...NEW_TIMING, repeat: "custom", ...simpleIn(cronExpr), cronExpr });

const minuteOf = (text: string): number | undefined => (/^\s*[0-5]?\d\s*$/.test(text) ? Number(text) : undefined);

/** What has to be filled in before there is a time to run at. */
export const whatTimingLacks = ({ repeat, minute, time, days, cronExpr }: TimingChoice): string | undefined => {
  switch (repeat) {
    case "hourly":
      return minuteOf(minute) === undefined ? "Give the minute as a whole number from 0 to 59" : undefined;
    case "custom":
      return cronExpr.trim() === "" ? "Write a cron expression, such as 0 7 * * 1-5" : undefined;
    case "weekly":
      return days.length === 0 ? "Choose at least one day" : time === "" ? "Choose a time" : undefined;
    default:
      return time === "" ? "Choose a time" : undefined;
  }
};

/** The expression that says a simple choice. */
const written = ({ repeat, minute, time, days, monthDay, cronExpr }: TimingChoice): string => {
  const [hour, past] = time.split(":").map(Number);
  const at = `${past} ${hour}`;
  switch (repeat) {
    case "hourly":
      return `${minuteOf(minute)} * * * *`;
    case "daily":
      return `${at} * * *`;
    case "weekdays":
      return `${at} * * 1-5`;
    case "weekly":
      return `${at} * * ${ascending(days).join(",")}`;
    case "monthly":
      return `${at} ${monthDay} * *`;
    case "custom":
      return cronExpr;
  }
};

/** The same for expressions that say the same times in another way: 1-5 and MON-FRI. */
const meaning = (cronExpr: string): string => written(timingOf(cronExpr));

/** The expression for what is chosen, undefined while something is lacking. One whose times nobody changed stays as it was written. */
export const cronOf = (choice: TimingChoice): string | undefined => {
  if (whatTimingLacks(choice) !== undefined) return undefined;
  const now = written(choice);
  return meaning(choice.cronExpr) === meaning(now) ? choice.cronExpr : now;
};

/** The same times in another way to repeat, as far as that can say them. */
export const repeating = (choice: TimingChoice, repeat: Repeat): TimingChoice => {
  if (repeat === "custom") return { ...choice, repeat, cronExpr: cronOf(choice) ?? choice.cronExpr };
  const typed = choice.repeat === "custom" ? simpleIn(choice.cronExpr) : undefined;
  const days = choice.repeat === "weekdays" && repeat === "weekly" ? { days: WEEKDAYS } : {};
  return { ...choice, ...typed, ...days, repeat };
};
