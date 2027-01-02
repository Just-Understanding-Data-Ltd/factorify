/**
 * Programmatic code-quality ratchet and circular-import guard for production files.
 *
 * Every new or clean production file must stay within every threshold in QUALITY_LIMITS.
 * Cold legacy files listed in quality-baseline.json are capped at their recorded worst
 * value per metric so complexity, nesting, let-soup, and nested ternaries can never grow.
 */
import { Schema } from "effect";
import type { FileMetrics } from "./code-quality-audit";

export const QUALITY_LIMITS = {
  maxFnLines: 120,
  maxStatements: 50,
  maxCyclomatic: 15,
  maxCognitive: 15,
  maxCallbackDepth: 3,
  maxLets: 4,
  maxNestedTernaries: 0,
} as const;

export type QualityMetric = keyof typeof QUALITY_LIMITS;

const METRICS: ReadonlyArray<QualityMetric> = [
  "maxFnLines",
  "maxStatements",
  "maxCyclomatic",
  "maxCognitive",
  "maxCallbackDepth",
  "maxLets",
  "maxNestedTernaries",
];

const METRIC_LABELS: Readonly<Record<QualityMetric, string>> = {
  maxFnLines: "function lines",
  maxStatements: "function statements",
  maxCyclomatic: "cyclomatic complexity",
  maxCognitive: "cognitive complexity",
  maxCallbackDepth: "nested callbacks",
  maxLets: "mutable let bindings in one function",
  maxNestedTernaries: "nested ternaries",
};

export type FileQualityCap = { readonly [K in QualityMetric]?: number | undefined };
export type QualityBaseline = Readonly<Record<string, FileQualityCap>>;

const FileQualityCapSchema = Schema.Struct({
  maxFnLines: Schema.optionalKey(Schema.Number),
  maxStatements: Schema.optionalKey(Schema.Number),
  maxCyclomatic: Schema.optionalKey(Schema.Number),
  maxCognitive: Schema.optionalKey(Schema.Number),
  maxCallbackDepth: Schema.optionalKey(Schema.Number),
  maxLets: Schema.optionalKey(Schema.Number),
  maxNestedTernaries: Schema.optionalKey(Schema.Number),
});

const BaselineSchema = Schema.Record(Schema.String, FileQualityCapSchema);
const decodeBaseline = Schema.decodeSync(Schema.fromJsonString(BaselineSchema));

export const parseQualityBaseline = (text: string): QualityBaseline => decodeBaseline(text);

/** Compute the worst observed value of every quality metric in one production file. */
export const fileWorstMetrics = (file: FileMetrics): Readonly<Record<QualityMetric, number>> => ({
  maxFnLines: file.functions.reduce((max, fn) => Math.max(max, fn.lines), 0),
  maxStatements: file.functions.reduce((max, fn) => Math.max(max, fn.statements), 0),
  maxCyclomatic: file.functions.reduce((max, fn) => Math.max(max, fn.cyclomatic), 0),
  maxCognitive: file.functions.reduce((max, fn) => Math.max(max, fn.cognitive), 0),
  maxCallbackDepth: file.functions.reduce((max, fn) => Math.max(max, fn.maxCallbackDepth), 0),
  maxLets: file.functions.reduce((max, fn) => Math.max(max, fn.letCount), 0),
  maxNestedTernaries: file.functions.reduce((max, fn) => Math.max(max, fn.nestedTernaries), 0),
});

/** Build the minimal baseline object covering only files and metrics that exceed QUALITY_LIMITS. */
export const computeQualityBaseline = (files: ReadonlyArray<FileMetrics>): QualityBaseline => {
  const entries: Array<readonly [string, FileQualityCap]> = [];
  for (const file of [...files].sort((a, b) => a.file.localeCompare(b.file))) {
    const worst = fileWorstMetrics(file);
    const breaches = METRICS.filter((metric) => worst[metric] > QUALITY_LIMITS[metric]);
    if (breaches.length === 0) continue;
    const cap: Record<string, number> = {};
    for (const metric of breaches) cap[metric] = worst[metric];
    entries.push([file.file, cap]);
  }
  return Object.fromEntries(entries);
};

/** Reject any circular file dependency cluster (strict zero tolerance). */
export const checkFileCycles = (cycles: ReadonlyArray<ReadonlyArray<string>>): ReadonlyArray<string> =>
  cycles.map((scc) => `Circular file dependency (${scc.length} files): ${scc.join(" <-> ")}. Extract shared types or helpers into a leaf module.`);

/** Reject any file that exceeds QUALITY_LIMITS without a baseline cap, or regresses past its baseline cap. */
export const checkQualityRatchet = (
  files: ReadonlyArray<FileMetrics>,
  baseline: QualityBaseline,
): ReadonlyArray<string> => {
  const failures: Array<string> = [];
  for (const file of files) {
    const worst = fileWorstMetrics(file);
    const cap = baseline[file.file];
    for (const metric of METRICS) {
      const value = worst[metric];
      const limit = QUALITY_LIMITS[metric];
      if (value <= limit) continue;
      const allowed = cap?.[metric];
      if (allowed === undefined) {
        failures.push(
          `${file.file}: ${METRIC_LABELS[metric]} is ${value} (limit ${limit}). Refactor into smaller cohesive modules or an explicit state machine.`,
        );
      } else if (value > allowed) {
        failures.push(
          `${file.file}: ${METRIC_LABELS[metric]} regressed to ${value} (baseline cap ${allowed}, limit ${limit}). Reduce complexity instead of raising the baseline.`,
        );
      }
    }
  }
  return failures;
};

/** Report baseline files or caps that have improved and should be tightened in quality-baseline.json. */
export const findStaleBaselineEntries = (
  files: ReadonlyArray<FileMetrics>,
  baseline: QualityBaseline,
): ReadonlyArray<string> => {
  const byPath = new Map(files.map((file) => [file.file, file]));
  const stale: Array<string> = [];
  for (const [path, cap] of Object.entries(baseline)) {
    const file = byPath.get(path);
    if (file === undefined) {
      stale.push(`${path}: file no longer exists; remove it from quality-baseline.json.`);
      continue;
    }
    const worst = fileWorstMetrics(file);
    for (const metric of METRICS) {
      const allowed = cap[metric];
      if (allowed === undefined) continue;
      const value = worst[metric];
      if (value < allowed) {
        stale.push(`${path}: ${metric} improved from ${allowed} to ${value}; tighten quality-baseline.json.`);
      }
    }
  }
  return stale;
};
