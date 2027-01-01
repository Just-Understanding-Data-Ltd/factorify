import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { auditRepository, type FileMetrics, findImportCycles, type FunctionMetrics } from "./code-quality-audit";
import {
  checkFileCycles,
  checkQualityRatchet,
  computeQualityBaseline,
  findStaleBaselineEntries,
  parseQualityBaseline,
} from "./quality-ratchet";

const root = resolve(import.meta.dirname, "../../..");

const sampleFn = (overrides: Partial<FunctionMetrics> = {}): FunctionMetrics => ({
  file: "packages/example/src/demo.ts",
  name: "demo",
  line: 1,
  lines: 20,
  statements: 8,
  params: 2,
  cyclomatic: 3,
  cognitive: 3,
  maxDepth: 2,
  maxCallbackDepth: 1,
  letCount: 1,
  boolLetCount: 0,
  nestedTernaries: 0,
  paramReassigns: 0,
  typeofChecks: 0,
  longConditions: 0,
  largeSwitches: 0,
  tryCatches: 0,
  bigDestructures: 0,
  churn: 0,
  hotspotScore: 0,
  ...overrides,
});

const sampleFile = (file: string, fns: ReadonlyArray<FunctionMetrics>): FileMetrics => ({
  file,
  codeLines: 80,
  churn: 0,
  maxCognitive: fns.reduce((m, f) => Math.max(m, f.cognitive), 0),
  totalCognitive: fns.reduce((s, f) => s + f.cognitive, 0),
  maxFnLines: fns.reduce((m, f) => Math.max(m, f.lines), 0),
  hotspotScore: 0,
  importsCount: 2,
  typeofCount: 0,
  switchCount: 0,
  letTotal: fns.reduce((s, f) => s + f.letCount, 0),
  boolFlags: fns.reduce((s, f) => s + f.boolLetCount, 0),
  functions: fns,
});

describe("quality ratchet and circular file dependency guard", () => {
  it("detects circular file import SCCs and reports them clearly", () => {
    const graph = new Map<string, ReadonlySet<string>>([
      ["a.ts", new Set(["b.ts"])],
      ["b.ts", new Set(["c.ts"])],
      ["c.ts", new Set(["a.ts"])],
      ["leaf.ts", new Set()],
    ]);
    const cycles = findImportCycles(graph);
    expect(cycles).toEqual([["a.ts", "b.ts", "c.ts"]]);
    expect(checkFileCycles(cycles)).toEqual([
      "Circular file dependency (3 files): a.ts <-> b.ts <-> c.ts. Extract shared types or helpers into a leaf module.",
    ]);
  });

  it("blocks breaches in new files, allows capped legacy files, and blocks regressions past cap", () => {
    const clean = sampleFile("packages/a/clean.ts", [sampleFn()]);
    const newBad = sampleFile("packages/a/new.ts", [sampleFn({ cognitive: 18, letCount: 5 })]);
    const legacyOk = sampleFile("packages/a/legacy.ts", [sampleFn({ cognitive: 22 })]);
    const legacyRegressed = sampleFile("packages/a/legacy.ts", [sampleFn({ cognitive: 23 })]);

    const baseline = computeQualityBaseline([legacyOk]);
    expect(baseline).toEqual({ "packages/a/legacy.ts": { maxCognitive: 22 } });

    expect(checkQualityRatchet([clean, legacyOk], baseline)).toEqual([]);
    expect(checkQualityRatchet([newBad], baseline)).toHaveLength(2);
    expect(checkQualityRatchet([legacyRegressed], baseline)[0]).toContain("regressed to 23 (baseline cap 22");
  });

  it("flags stale baseline entries when a file improves or is deleted", () => {
    const improved = sampleFile("packages/a/legacy.ts", [sampleFn({ cognitive: 19 })]);
    const baseline = {
      "packages/a/legacy.ts": { maxCognitive: 22 },
      "packages/a/gone.ts": { maxFnLines: 140 },
    };
    expect(findStaleBaselineEntries([improved], baseline)).toEqual([
      "packages/a/legacy.ts: maxCognitive improved from 22 to 19; tighten quality-baseline.json.",
      "packages/a/gone.ts: file no longer exists; remove it from quality-baseline.json.",
    ]);
  });

  it("keeps quality-baseline.json tight against the live repository with zero file cycles and zero >50-statement prod functions", () => {
    const summary = auditRepository(root);
    const baseline = parseQualityBaseline(readFileSync(join(import.meta.dirname, "quality-baseline.json"), "utf8"));
    expect(checkFileCycles(summary.cycles)).toEqual([]);
    expect(checkQualityRatchet(summary.files, baseline)).toEqual([]);
    expect(findStaleBaselineEntries(summary.files, baseline)).toEqual([]);
    // Zero production files should exceed the 50-statement cap.
    const statementCaps = Object.entries(baseline).filter(([, cap]) => cap.maxStatements !== undefined);
    expect(statementCaps).toEqual([]);
  }, 30_000);
});
