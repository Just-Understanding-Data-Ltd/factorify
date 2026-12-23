import { Cron, DateTime, Option, Result } from "effect";
import type { CronPreset } from "./schedule-schema";

export const CRON_PRESETS: ReadonlyArray<CronPreset> = [
  { id: "every-15m", label: "Every 15 min", cronExpr: "*/15 * * * *", description: "Runs every 15 minutes" },
  { id: "hourly", label: "Hourly", cronExpr: "0 * * * *", description: "Runs at the top of every hour" },
  { id: "daily-07", label: "Daily 07:00", cronExpr: "0 7 * * *", description: "Runs every morning at 07:00" },
  { id: "weekdays-08", label: "Weekdays 08:00", cronExpr: "0 8 * * 1-5", description: "Runs Monday to Friday at 08:00" },
  { id: "weekly-mon", label: "Weekly Mon 06:00", cronExpr: "0 6 * * 1", description: "Runs every Monday at 06:00" },
];

/** The most days that each month can have, from January on. */
const LONGEST_MONTHS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/**
 * Whether an expression that names days of the month and days of the week takes a day that is either of
 * them. It does, as cron has it, unless one of the two starts with `*`, such as a star with a step: then a
 * day has to be both.
 */
export const takesEitherDay = (expr: string, { days, weekdays }: Cron.Cron): boolean => {
  const [dayOfMonth = "", , dayOfWeek = ""] = expr.trim().split(/\s+/).slice(-3);
  return days.size > 0 && weekdays.size > 0 && !dayOfMonth.startsWith("*") && !dayOfWeek.startsWith("*");
};

/** Whether there is a year with a day that the expression names: there is none with a 30 February. */
const hasDay = (expr: string, cron: Cron.Cron): boolean =>
  cron.days.size === 0 ||
  takesEitherDay(expr, cron) ||
  LONGEST_MONTHS.some((length, index) => (cron.months.size === 0 || cron.months.has(index + 1)) && Math.min(...cron.days) <= length);

const neverComes = (expr: string): string => `"${expr}" names a day that never comes`;

/** Why an expression cannot be read, in words that name the part it is about. */
const unreadable = (expr: string, { input = "", message }: Cron.CronParseError): string =>
  message.startsWith("Invalid number of segments")
    ? `"${expr}" is not a cron expression. One has five parts: minute, hour, day of the month, month and day of the week, such as 0 7 * * 1-5`
    : `"${input}" cannot be used in the cron expression "${expr}": ${message.slice(0, 1).toLowerCase()}${message.slice(1)}`;

export const parseCronExpression = (
  expr: string,
  timezone?: string,
): { readonly ok: true; readonly cron: Cron.Cron } | { readonly ok: false; readonly message: string } => {
  const trimmed = expr.trim();
  // Always parse with a zone: an unzoned cron follows the host's clock, not UTC.
  const named = timezone?.trim() ?? "";
  const zone = DateTime.zoneFromString(named.length === 0 || named.toUpperCase() === "UTC" ? "UTC" : named);
  if (Option.isNone(zone)) return { ok: false, message: `There is no time zone "${named}"` };
  const read = (onDstOverlap: "earlier" | "both") => Cron.parse(trimmed, zone.value, { onDstOverlap });
  // When the clocks go back an hour comes twice. A schedule that runs in every hour (`*` reads as no hours) takes both.
  const parsed = Result.flatMap(read("earlier"), (cron) => (cron.hours.size % 24 === 0 ? read("both") : Result.succeed(cron)));
  if (Result.isFailure(parsed)) return { ok: false, message: unreadable(trimmed, parsed.failure) };
  // Asked here, as looking for a day that never comes takes over a second.
  return hasDay(trimmed, parsed.success) ? { ok: true, cron: parsed.success } : { ok: false, message: neverComes(trimmed) };
};

/** When this expression is next due after a moment, or why it never is. */
export const computeNextFire = (
  expr: string,
  timezone: string | undefined,
  after: Date,
): { readonly ok: true; readonly at: string } | { readonly ok: false; readonly message: string } => {
  const parsed = parseCronExpression(expr, timezone);
  if (!parsed.ok) return parsed;
  try {
    return { ok: true, at: Cron.next(parsed.cron, after).toISOString() };
  } catch {
    return { ok: false, message: neverComes(expr.trim()) };
  }
};

/** After a long outage the slots of a busy schedule are counted up to here, so that one firing stays short. */
const MAX_COUNTED_SLOTS = 1_000;

/**
 * The slots that fell due from `firstDue`, which has passed, up to and including `now`: the latest, and
 * how many came before it.
 */
export const computeDueSlots = (
  expr: string,
  timezone: string,
  firstDue: string,
  now: Date,
): { readonly latest: string; readonly earlier: number } => {
  const parsed = parseCronExpression(expr, timezone);
  if (!parsed.ok) return { latest: firstDue, earlier: 0 };
  try {
    // `prev` leaves out the moment it is given, and a slot at `now` is due.
    const latest = Cron.prev(parsed.cron, new Date(now.getTime() + 1));
    let slot = new Date(firstDue);
    let earlier = 0;
    for (; slot < latest && earlier < MAX_COUNTED_SLOTS; earlier += 1) slot = Cron.next(parsed.cron, slot);
    return { latest: earlier === 0 ? firstDue : latest.toISOString(), earlier };
  } catch {
    return { latest: firstDue, earlier: 0 };
  }
};

export const computeUpcomingFireIsos = (expr: string, timezone: string, count: number, after: Date): ReadonlyArray<string> => {
  const parsed = parseCronExpression(expr, timezone);
  if (!parsed.ok) return [];
  const out: Array<string> = [];
  let cursor = after;
  for (let i = 0; i < count; i += 1) {
    try {
      const nextDate = Cron.next(parsed.cron, cursor);
      out.push(nextDate.toISOString());
      cursor = new Date(nextDate.getTime() + 1000);
    } catch {
      break;
    }
  }
  return out;
};
