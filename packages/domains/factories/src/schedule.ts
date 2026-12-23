import { Cron, Result } from "effect";

export interface CronPreset {
  readonly id: string;
  readonly label: string;
  readonly cronExpr: string;
  readonly description: string;
}

export const CRON_PRESETS: ReadonlyArray<CronPreset> = [
  { id: "every-15m", label: "Every 15 min", cronExpr: "*/15 * * * *", description: "Runs every 15 minutes" },
  { id: "hourly", label: "Hourly", cronExpr: "0 * * * *", description: "Runs at the top of every hour" },
  { id: "daily-07", label: "Daily 07:00", cronExpr: "0 7 * * *", description: "Runs every morning at 07:00" },
  { id: "weekdays-08", label: "Weekdays 08:00", cronExpr: "0 8 * * 1-5", description: "Runs Monday to Friday at 08:00" },
  { id: "weekly-mon", label: "Weekly Mon 06:00", cronExpr: "0 6 * * 1", description: "Runs every Monday at 06:00" },
];

export const parseCronExpression = (
  expr: string,
  timezone?: string,
): { readonly ok: true; readonly cron: Cron.Cron } | { readonly ok: false; readonly message: string } => {
  const trimmed = expr.trim();
  if (trimmed.length === 0) {
    return { ok: false, message: "Cron expression cannot be empty" };
  }
  // Always parse with a zone: an unzoned cron follows the host's clock, not UTC.
  const named = timezone?.trim() ?? "";
  const tz = named.length === 0 || named.toUpperCase() === "UTC" ? "UTC" : named;
  const read = (onDstOverlap: "earlier" | "both") => Cron.parse(trimmed, tz, { onDstOverlap });
  // When the clocks go back an hour comes twice. A schedule that runs in every hour (`*` reads as no hours) takes both.
  const parsed = Result.flatMap(read("earlier"), (cron) => (cron.hours.size % 24 === 0 ? read("both") : Result.succeed(cron)));
  if (Result.isFailure(parsed)) {
    return {
      ok: false,
      message: parsed.failure.message || `Invalid cron expression "${trimmed}"`,
    };
  }
  return { ok: true, cron: parsed.success };
};

export const computeNextFireIso = (
  expr: string,
  timezone?: string,
  after: Date = new Date(),
): string | null => {
  const parsed = parseCronExpression(expr, timezone);
  if (!parsed.ok) return null;
  try {
    return Cron.next(parsed.cron, after).toISOString();
  } catch {
    return null;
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

export const computeUpcomingFireIsos = (
  expr: string,
  timezone?: string,
  count = 3,
  after: Date = new Date(),
): ReadonlyArray<string> => {
  const parsed = parseCronExpression(expr, timezone);
  if (!parsed.ok) return [];
  const capped = Math.max(0, Math.min(20, count));
  const out: Array<string> = [];
  let cursor = after;
  for (let i = 0; i < capped; i += 1) {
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
