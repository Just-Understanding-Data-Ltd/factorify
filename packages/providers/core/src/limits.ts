/** Makes what agents say of the limits of a subscription alike: each has its own names and its own way to tell the time. */
import { DateTime, Option } from "effect";
import type { ProviderLimit } from "./model";

/** One limit, as an agent tells of it. */
export interface SaidLimit extends Pick<ProviderLimit, "models"> {
  readonly periodMinutes: number | null | undefined;
  /** In percent. */
  readonly usedPct: number | null | undefined;
  /** An ISO time, or milliseconds since 1970. */
  readonly resetsAt?: string | number | null | undefined;
}

const HOUR = 60;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const YEAR = 366 * DAY;

const counted = (count: number, unit: string): string => `${count} ${unit}${count === 1 ? "" : "s"}`;

const nameOf = (minutes: number): string => {
  if (minutes === DAY) return "Daily";
  if (minutes === WEEK) return "Weekly";
  if (minutes >= 28 * DAY && minutes <= 31 * DAY) return "Monthly";
  if (minutes % DAY === 0) return counted(minutes / DAY, "day");
  return minutes % HOUR === 0 ? counted(minutes / HOUR, "hour") : counted(minutes, "minute");
};

/** Nothing for the start of 1970, which is how some agents say that they know no time. */
const isoOf = (time: string | number): string | undefined =>
  DateTime.make(time).pipe(
    Option.filter((read) => DateTime.toEpochMillis(read) > 0),
    Option.map(DateTime.formatIso),
    Option.getOrUndefined,
  );

/** The limits that can be told of: one of no known length, or of which nobody knows how much is used, says nothing. */
export const limitsFrom = (said: ReadonlyArray<SaidLimit>): ReadonlyArray<ProviderLimit> =>
  said.flatMap(({ periodMinutes, usedPct, resetsAt, models }) => {
    // Codex says 299 minutes for five hours.
    const minutes = Math.round((periodMinutes ?? 0) / 5) * 5;
    if (!(minutes > 0 && minutes <= YEAR) || typeof usedPct !== "number" || Number.isNaN(usedPct)) return [];
    const restart = resetsAt ? isoOf(resetsAt) : undefined;
    return [
      {
        name: nameOf(minutes),
        ...(models === undefined ? {} : { models }),
        periodMinutes: minutes,
        remainingPct: Math.round(Math.min(100, Math.max(0, 100 - usedPct)) * 10) / 10,
        ...(restart === undefined ? {} : { resetsAt: restart }),
      },
    ];
  });
