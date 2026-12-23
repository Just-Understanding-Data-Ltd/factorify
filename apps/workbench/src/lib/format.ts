import { Option, Schema } from "effect";

/** Two decimals, and four for what is less than a cent. */
export const fmtUsd = (millicents: number | null | undefined): string => {
  if (millicents === null || millicents === undefined) return "Unlimited";
  return `$${(millicents / 100_000).toFixed(millicents > 0 && millicents < 995 ? 4 : 2)}`;
};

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
export const fmtHour = fmtInstant((instant) => String(instant.getHours()).padStart(2, "0"));
export const fmtDateTime = fmtInstant((instant) => `${dayOf(instant)} ${timeOf(instant)}`);

const UNITS = [["day", 86_400_000], ["hour", 3_600_000], ["minute", 60_000]] as const;
const fromNow = new Intl.RelativeTimeFormat("en");

/** How long ago an instant was, or how long it is until then: "5 minutes ago", "in 3 hours". */
export const fmtFromNow = (iso: string | null | undefined, now: number): string =>
  fmtInstant((instant) => {
    const away = instant.getTime() - now;
    const unit = UNITS.find(([, length]) => Math.abs(away) >= length);
    if (unit === undefined) return away > 0 ? "in a moment" : "just now";
    const [name, length] = unit;
    return fromNow.format(Math.trunc(away / length), name);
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
