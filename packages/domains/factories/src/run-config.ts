import { createHash } from "node:crypto";
import type { Schema } from "effect";

/** JSON with its keys in order. */
const canonicalJson = (value: Schema.Json): string => {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, item]) => `${JSON.stringify(k)}:${canonicalJson(item)}`).join(",")}}`;
};

/**
 * The SHA-256 of a run's settings in their canonical form. It is stored in the run's manifest, so two
 * runs with the same settings can be told to be the same whatever order their keys came in.
 */
export const hashRunConfig = (runConfig: Schema.JsonObject): string =>
  createHash("sha256").update(canonicalJson(runConfig)).digest("hex");
