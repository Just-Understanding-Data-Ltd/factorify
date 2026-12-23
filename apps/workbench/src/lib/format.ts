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

export const fmtShortTime = (iso: string | null | undefined): string => {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 19);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
};

export const fmtDateTime = (iso: string | null | undefined): string => {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 19);
  return `${d.toLocaleDateString([], { month: "short", day: "numeric" })} ${d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}`;
};

/** Decode a JSON string with `schema`, or `fallback` when it is empty, malformed or another shape. */
export const parseJsonSafe = <A>(schema: Schema.Decoder<A>, raw: string | null | undefined, fallback: NoInfer<A>): A =>
  raw ? Option.getOrElse(Schema.decodeUnknownOption(Schema.fromJsonString(schema))(raw), () => fallback) : fallback;

export const isJson = (text: string): boolean => Option.isSome(Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))(text));

export const prettyJson = (raw: string | null | undefined): string => {
  if (!raw) return "{}";
  const value = parseJsonSafe(Schema.UndefinedOr(Schema.Json), raw, undefined);
  return value === undefined ? raw : JSON.stringify(value, null, 2);
};
