import { Option, Schema } from "effect";

export const fmtUsd = (millicents: number | null | undefined): string => {
  if (millicents === null || millicents === undefined) return "Unlimited";
  return `$${(millicents / 100_000).toFixed(4)}`;
};

export const fmtDuration = (ms: number | null | undefined): string => {
  if (ms === null || ms === undefined || ms < 0) return "-";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  // Rounded before it is split, so that no duration says 60 seconds.
  if (ms < 59_950) return `${(ms / 1000).toFixed(1)}s`;
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)}m ${total % 60}s`;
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

/** Decode a JSON string with `schema`, or `fallback` when it is empty, malformed or another shape. */
export const parseJsonSafe = <A>(schema: Schema.Decoder<A>, raw: string | null | undefined, fallback: NoInfer<A>): A =>
  raw ? Option.getOrElse(Schema.decodeUnknownOption(Schema.fromJsonString(schema))(raw), () => fallback) : fallback;

export const isJson = (text: string): boolean => Option.isSome(Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))(text));

export const prettyJson = (raw: string | null | undefined): string => {
  if (!raw) return "{}";
  const value = parseJsonSafe(Schema.UndefinedOr(Schema.Json), raw, undefined);
  return value === undefined ? raw : JSON.stringify(value, null, 2);
};
