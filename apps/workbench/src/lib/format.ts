import { DateTime, Option, Schema } from "effect";

/** Two decimals, and four for what is less than a cent. */
export const fmtUsd = (millicents: number | null | undefined): string => {
  if (millicents === null || millicents === undefined) return "Unlimited";
  const decimals = millicents > 0 && millicents < 995 ? 4 : 2;
  return `$${(millicents / 100_000).toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}`;
};

const number = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 1 });
/** A count, a share or a score: "1,284", "86.4". */
export const fmtNumber = (value: number): string => number.format(value);

/** A share in whole percent. One that is not all or nothing does not read as if it were. */
export const inPercent = (share: number): number => (share > 0 && share < 1 ? Math.min(99, Math.max(1, Math.round(share * 100))) : share > 0 ? 100 : 0);

const list = new Intl.ListFormat("en-GB");
/** Things in a row, as a sentence names them: "Tides, moons and waves". */
export const fmtList = (things: Iterable<string>): string => list.format(things);

export const fmtDuration = (ms: number | null | undefined): string => {
  if (ms === null || ms === undefined || ms < 0) return "-";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  // Rounded before it is split, so that no duration says 60 seconds.
  if (ms < 59_950) return `${(ms / 1000).toFixed(1)}s`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ${minutes % 60}m` : `${Math.floor(hours / 24)}d ${hours % 24}h`;
};

export const fmtBytes = (bytes: number | null | undefined): string => {
  if (bytes === null || bytes === undefined || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
};

/** An instant in words, a dash when there is none, and the text as it is when it names none. */
const fmtInstant = (inWords: (instant: Date) => string) => (iso: string | null | undefined): string => {
  if (!iso) return "-";
  const instant = new Date(iso);
  return Number.isNaN(instant.getTime()) ? iso.slice(0, 19) : inWords(instant);
};
const timeOf = (instant: Date): string => instant.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

const dayOf = (instant: Date): string => instant.toLocaleDateString([], { month: "short", day: "numeric" });

export const fmtShortTime = fmtInstant(timeOf);
export const fmtDay = fmtInstant(dayOf);
export const fmtDateTime = fmtInstant((instant) => `${dayOf(instant)} ${timeOf(instant)}`);

/** Their names by number, as a clock counts them: a week from Sunday, which is 0, and a year from January, which is the first. */
export const WEEKDAYS: ReadonlyArray<string> = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
export const MONTHS: ReadonlyArray<string> = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** 07:05 */
export const clockTime = (hour: number, minute: number): string => `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;

/** What the clock and the calendar of a zone say at an instant: the reader's own when the zone is not known. */
const inZone = (instant: number, timezone?: string): DateTime.DateTime.PartsWithWeekday =>
  DateTime.toParts(
    DateTime.makeZonedUnsafe(instant, {
      timeZone: Option.getOrElse(timezone === undefined ? Option.none() : DateTime.zoneFromString(timezone), () => DateTime.zoneMakeLocal()),
    }),
  );
const [MINUTE, HOUR, DAY] = [60_000, 3_600_000, 86_400_000];
/** The day that the calendar of a zone shows at an instant, as a number that goes up by one a day. */
const dayIn = (instant: number, timezone?: string): number => {
  const { year, month, day } = inZone(instant, timezone);
  return Date.UTC(year, month - 1, day) / DAY;
};

const fromNow = new Intl.RelativeTimeFormat("en");

/**
 * How long ago an instant was, or how long it is until then: "5 minutes ago", "in 3 hours". What is past is told
 * in full units, as an age is, and what is to come by the nearest. The days until then are those of the reader's
 * calendar, so that they fit a day that is named beside them.
 */
export const fmtFromNow = (iso: string | null | undefined, now: number): string =>
  fmtInstant((instant) => {
    const away = instant.getTime() - now;
    const ahead = away > 0;
    const count = (unit: number) => (ahead ? Math.round(away / unit) : Math.trunc(away / unit));
    if (count(MINUTE) === 0) return ahead ? "in a moment" : "just now";
    if (Math.abs(count(MINUTE)) < 60) return fromNow.format(count(MINUTE), "minute");
    if (Math.abs(count(HOUR)) < 24) return fromNow.format(count(HOUR), "hour");
    return fromNow.format(ahead ? Math.max(1, dayIn(instant.getTime()) - dayIn(now)) : count(DAY), "day");
  })(iso);

/** How long ago something happened: "just now" also when the clock that a page goes by has not come that far. */
export const fmtAgo = (iso: string | null | undefined, now: number): string => fmtFromNow(iso, Math.max(now, Date.parse(iso ?? "")));

/**
 * An instant as a person names it, by the reader's own clock or that of a zone: "today at 19:00",
 * "Friday at 07:00", "Mon 4 January at 07:00". Where it is another day than where the reader is,
 * nothing is "today": nobody could tell whose.
 */
export const fmtDayAndTime = (iso: string, now: number, timezone?: string): string =>
  fmtInstant((instant) => {
    const then = inZone(instant.getTime(), timezone);
    const today = dayIn(now, timezone);
    const away = dayIn(instant.getTime(), timezone) - today;
    const weekday = WEEKDAYS[then.weekDay] ?? "";
    // Nobody has to think which year a month of the last or the next ten is in.
    const year = Math.abs(away) > 300 ? ` ${then.year}` : "";
    const near = today === dayIn(now) ? { "-1": "yesterday", "0": "today", "1": "tomorrow" }[String(away)] : undefined;
    const day = near ?? (Math.abs(away) < 7 ? weekday : `${weekday.slice(0, 3)} ${then.day} ${MONTHS[then.month - 1]}${year}`);
    return `${day} at ${clockTime(then.hour, then.minute)}`;
  })(iso);

/** Decode a JSON string with `schema`, or `fallback` when it is empty, malformed or another shape. */
export const parseJsonSafe = <A>(schema: Schema.Decoder<A>, raw: string | null | undefined, fallback: NoInfer<A>): A =>
  raw ? Option.getOrElse(Schema.decodeUnknownOption(Schema.fromJsonString(schema))(raw), () => fallback) : fallback;

export const isJson = (text: string): boolean => Option.isSome(Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))(text));

export const prettyJson = (raw: string | null | undefined): string => {
  if (!raw) return "{}";
  const value = parseJsonSafe(Schema.UndefinedOr(Schema.Json), raw, undefined);
  return value === undefined ? raw : JSON.stringify(value, null, 2);
};
