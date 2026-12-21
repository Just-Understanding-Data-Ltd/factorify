import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sweepStaleScratch } from "./scratch-sweep";

const dirs: Array<string> = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("scratch sweep", () => {
  // Job folders kept after an R2 failure and per-run agent workspaces were never removed,
  // so the Studio's disk filled over time.
  it("removes folders untouched for longer than the cutoff and keeps the rest", () => {
    const root = mkdtempSync(join(tmpdir(), "factorify-sweep-"));
    dirs.push(root);
    const now = Date.now();
    const old = join(root, "factorify-job-old");
    const fresh = join(root, "factorify-job-fresh");
    mkdirSync(old);
    mkdirSync(fresh);
    writeFileSync(join(old, "draft.md"), "x");
    const tenDaysAgo = (now - 10 * 24 * 3600 * 1000) / 1000;
    utimesSync(join(old, "draft.md"), tenDaysAgo, tenDaysAgo);
    utimesSync(old, tenDaysAgo, tenDaysAgo);
    const looseFile = join(root, "notes.txt");
    writeFileSync(looseFile, "keep");
    utimesSync(looseFile, tenDaysAgo, tenDaysAgo);

    const removed = sweepStaleScratch([root, join(root, "missing")], 7 * 24 * 3600 * 1000, now);

    expect(removed).toEqual([old]);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(looseFile)).toBe(true);
  });

  it("keeps an old folder that has a recently changed file inside", () => {
    const root = mkdtempSync(join(tmpdir(), "factorify-sweep-"));
    dirs.push(root);
    const now = Date.now();
    const ws = join(root, "run_active");
    mkdirSync(join(ws, "nested"), { recursive: true });
    writeFileSync(join(ws, "nested", "session.json"), "{}");
    const tenDaysAgo = (now - 10 * 24 * 3600 * 1000) / 1000;
    utimesSync(join(ws, "nested"), tenDaysAgo, tenDaysAgo);
    utimesSync(ws, tenDaysAgo, tenDaysAgo);

    expect(sweepStaleScratch([root], 7 * 24 * 3600 * 1000, now)).toEqual([]);
    expect(existsSync(ws)).toBe(true);
  });
});
