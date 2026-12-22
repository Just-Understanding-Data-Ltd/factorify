import { createHash } from "node:crypto";

export type RunConfigValue =
  | string
  | number
  | boolean
  | null
  | ReadonlyArray<RunConfigValue>
  | { readonly [key: string]: RunConfigValue };

export type RunConfigObject = { readonly [key: string]: RunConfigValue };

/** Deterministic key-sorted JSON serialization so object key order never drifts run hashes. */
export const canonicalizeRunConfig = (value: RunConfigValue): string => {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalizeRunConfig).join(",")}]`;
  }
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, item]) => `${JSON.stringify(k)}:${canonicalizeRunConfig(item)}`).join(",")}}`;
};

/**
 * The SHA-256 of a run's settings in their canonical form. It is stored in the run's manifest, so two
 * runs with the same settings can be told to be the same whatever order their keys came in.
 */
export const hashRunConfig = (runConfig: RunConfigObject): string =>
  createHash("sha256").update(canonicalizeRunConfig(runConfig)).digest("hex");
