import { existsSync, lutimesSync, mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "@factorify/testing/testing";
import { describe, expect, it } from "vitest";
import { sweepStaleScratch } from "./scratch-sweep";

describe("scratch sweep", () => {
  // Job folders kept after an R2 failure and per-run agent workspaces were never removed,
  // so the Studio's disk filled over time.
  it("removes folders untouched for longer than the cutoff and keeps the rest", () => {
    const root = tempDir();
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
    const root = tempDir();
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

  // As a Python environment has after its Python was updated, and as an agent makes to a project it works in.
  it.each(["nowhere", "in-use"])("goes by a link itself and not by what it leads to: %s", (target) => {
    const elsewhere = tempDir();
    writeFileSync(join(elsewhere, "in-use"), "just changed");
    const root = tempDir();
    const now = Date.now();
    const old = join(root, "run_old");
    mkdirSync(old);
    symlinkSync(join(elsewhere, target), join(old, "link"));
    const tenDaysAgo = (now - 10 * 24 * 3600 * 1000) / 1000;
    lutimesSync(join(old, "link"), tenDaysAgo, tenDaysAgo);
    utimesSync(old, tenDaysAgo, tenDaysAgo);

    expect(sweepStaleScratch([root], 7 * 24 * 3600 * 1000, now)).toEqual([old]);
    expect(existsSync(join(elsewhere, "in-use"))).toBe(true);
  });
});
