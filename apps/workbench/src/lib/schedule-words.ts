/**
 * When a schedule runs, in words. They are made from what its expression means to the control plane and not
 * from how it is written, so `0 7 * * 1-5` and `0 7 * * MON-FRI` read the same. An expression that has no
 * short sentence gets none: whoever shows it shows the expression.
 */
import { parseCronExpression, takesEitherDay } from "@factorify/application/control-plane/schemas";
import { DateTime, Option } from "effect";
import { clockTime, MONTHS, WEEKDAYS } from "./format";
import { sentence } from "./utils";

const listed = new Intl.ListFormat("en-GB");
const list = (words: Iterable<string>): string => listed.format(words);

/** More of them than this make no sentence that anybody reads. */
const MOST_NAMED = 4;

const ordinals = new Intl.PluralRules("en", { type: "ordinal" });
const ENDINGS = { zero: "th", one: "st", two: "nd", few: "rd", many: "th", other: "th" } as const;

/** 1st, 2nd, 3rd, 11th. */
export const inOrdinal = (day: number): string => `${day}${ENDINGS[ordinals.select(day)]}`;

/** "London time", "UTC", "UTC+05:30", and a zone that nobody knows as it is written. */
export const zoneInWords = (timezone: string): string => {
  if (Option.isNone(DateTime.zoneFromString(timezone))) return timezone;
  if (/^[+-]\d/.test(timezone)) return `UTC${timezone}`;
  const city = (timezone.split("/").at(-1) ?? timezone).replaceAll("_", " ");
  if (city.toUpperCase() === "UTC") return "UTC";
  return timezone.includes("/") && !timezone.startsWith("Etc/") ? `${city} time` : city;
};

const inOrder = (values: Iterable<number>): ReadonlyArray<number> => [...values].sort((a, b) => a - b);
const upTo = (count: number): ReadonlyArray<number> => Array.from({ length: count }, (_, value) => value);

/** First and last of numbers that follow on from each other. */
const spanOf = (values: ReadonlyArray<number>): readonly [number, number] | undefined => {
  const [first] = values;
  const last = values.at(-1);
  return first !== undefined && last !== undefined && last - first === values.length - 1 ? [first, last] : undefined;
};

/** The first of numbers that come round evenly within a cycle, and how far apart they are: 0 and 15 for 0, 15, 30 and 45 of 60. */
const beatOf = (values: ReadonlyArray<number>, cycle: number): { readonly first: number; readonly step: number } | undefined => {
  const [first] = values;
  const step = cycle / values.length;
  return first !== undefined && values.length > 1 && first < step && values.every((value, index) => value === first + index * step) ? { first, step } : undefined;
};

/** What a schedule does within a day: at these times of it, or over and over. `names` says whether it names an hour, which only means something in a zone. */
type WithinDay = { readonly at: string } | { readonly over: string; readonly names: boolean };

const withinDay = (minutes: ReadonlyArray<number>, hours: ReadonlyArray<number>): WithinDay | undefined => {
  if (minutes.length * hours.length <= MOST_NAMED) {
    return { at: `at ${list(hours.flatMap((hour) => minutes.map((minute) => clockTime(hour, minute))))}` };
  }
  const everyHour = hours.length === 24;
  const span = spanOf(hours);
  const lastMinute = minutes.at(-1) ?? 0;
  const [minute] = minutes;

  if (minutes.length > 1) {
    const beat = beatOf(minutes, 60);
    if (beat !== undefined && beat.first === 0) {
      const over = beat.step === 1 ? "Every minute" : `Every ${beat.step} minutes`;
      if (everyHour) return { over, names: false };
      return span && { over: `${over} from ${clockTime(span[0], 0)} to ${clockTime(span[1], lastMinute)}`, names: true };
    }
    return everyHour && minutes.length <= MOST_NAMED ? { over: `Every hour at ${list(minutes.map(String))} minutes past`, names: false } : undefined;
  }

  if (minute === undefined) return undefined;
  const past = minute === 0 ? "" : ` at ${minute} ${minute === 1 ? "minute" : "minutes"} past`;
  if (everyHour) return { over: `Every hour${past}`, names: false };
  const beat = beatOf(hours, 24);
  if (beat !== undefined) {
    return beat.first === 0
      ? { over: `Every ${beat.step} hours${past}`, names: false }
      : { over: `Every ${beat.step} hours from ${clockTime(beat.first, minute)}`, names: true };
  }
  return span && { over: `Every hour from ${clockTime(span[0], minute)} to ${clockTime(span[1], minute)}`, names: true };
};

/** Days of the week, as "every" goes before them ("weekday") and as a sentence goes on with them ("on weekdays"). */
const weekdaysInWords = (weekdays: ReadonlyArray<number>): { readonly every: string; readonly on: string } => {
  if (weekdays.length === 0) return { every: "day", on: "" };
  if (weekdays.length === 5 && spanOf(weekdays)?.[0] === 1) return { every: "weekday", on: "on weekdays" };
  const [missing] = WEEKDAYS.filter((_, day) => !weekdays.includes(day));
  if (weekdays.length === 6 && missing !== undefined) return { every: `day except ${missing}`, on: `except on ${missing}s` };
  // A week starts on Monday, so that Saturday comes before Sunday.
  const names = [...weekdays].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7)).flatMap((day) => WEEKDAYS[day] ?? []);
  return { every: list(names), on: `on ${list(names.map((name) => `${name}s`))}` };
};

/** "on the 1st and 15th of every month", or undefined for days that are too many to name. */
const monthDaysInWords = (days: ReadonlyArray<number>, months: ReadonlyArray<string>): string | undefined => {
  const [day = 1] = days;
  const [month] = months;
  // Most years have no 29 February.
  if (days.length === 1 && months.length === 1) return day === 29 && month === "February" ? undefined : `on ${day} ${month}`;
  const span = days.length > 2 ? spanOf(days) : undefined;
  if (span === undefined && days.length > MOST_NAMED) return undefined;
  const named = span ? `from the ${inOrdinal(span[0])} to the ${inOrdinal(span[1])}` : `on the ${list(days.map(inOrdinal))}`;
  return `${named} of ${months.length > 0 ? list(months) : days.length === 1 && day > 28 ? "the months that have one" : "every month"}`;
};

/** The days of a schedule, as a sentence starts with them ("Every weekday") and as one goes on with them ("on weekdays"). */
const daysInWords = (
  days: ReadonlyArray<number>,
  weekdays: ReadonlyArray<number>,
  months: ReadonlyArray<string>,
): { readonly start: string; readonly on: string } | undefined => {
  const weekly = weekdaysInWords(weekdays);
  if (days.length === 0) {
    const during = months.length > 0 ? ` in ${list(months)}` : "";
    return { start: `Every ${weekly.every}${during}`, on: `${weekly.on}${during}`.trim() };
  }
  const monthly = monthDaysInWords(days, months);
  if (monthly === undefined) return undefined;
  if (weekdays.length === 0) return { start: days.length === 1 && months.length === 1 ? `Every year ${monthly}` : sentence(monthly), on: monthly };
  return months.length === 0 ? { start: `${sentence(monthly)} and every ${weekly.every}`, on: `${monthly} and ${weekly.on}` } : undefined;
};

/**
 * "Every weekday at 07:00, London time", and without its end when no zone is given. Undefined for an expression
 * that has no short sentence or cannot be read.
 */
export const timingInWords = (cronExpr: string, timezone?: string): string | undefined => {
  const parsed = parseCronExpression(cronExpr, timezone);
  if (!parsed.ok) return undefined;
  const { cron } = parsed;
  if (cron.seconds.size !== 1 || !cron.seconds.has(0)) return undefined;

  // Everything that there is of something is the same as naming none.
  const some = (values: ReadonlySet<number>, all: number) => (values.size === all ? [] : inOrder(values));
  const either = takesEitherDay(cronExpr, cron);
  const named = { days: some(cron.days, 31), weekdays: some(cron.weekdays, 7) };
  const anyDay = either && (named.days.length === 0 || named.weekdays.length === 0);
  if (!either && named.days.length > 0 && named.weekdays.length > 0) return undefined;
  const months = some(cron.months, 12).flatMap((month) => MONTHS[month - 1] ?? []);
  const days = daysInWords(anyDay ? [] : named.days, anyDay ? [] : named.weekdays, months);
  const minutes = cron.minutes.size === 0 ? upTo(60) : inOrder(cron.minutes);
  const hours = cron.hours.size === 0 ? upTo(24) : inOrder(cron.hours);
  const within = withinDay(minutes, hours);
  if (days === undefined || within === undefined) return undefined;

  const zone = timezone === undefined ? "" : `, ${zoneInWords(timezone)}`;
  if ("at" in within) return `${days.start} ${within.at}${zone}`;
  const words = days.on === "" ? within.over : `${within.over} ${days.on}`;
  return within.names || days.on !== "" ? `${words}${zone}` : words;
};
