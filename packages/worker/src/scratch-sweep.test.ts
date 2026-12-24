import { existsSync, lutimesSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "@factorify/testing/testing";
import { describe, expect, it } from "vitest";
import { SCRATCH_MAX_AGE_MS, sweepStaleScratch } from "./scratch-sweep";

const now = Date.now();
/** Have these look untouched for ten days. */
const age = (...paths: ReadonlyArray<string>) => {
  const tenDaysAgo = now / 1000 - 10 * 24 * 3600;
  for (const path of paths) lutimesSync(path, tenDaysAgo, tenDaysAgo);
};

describe("scratch sweep", () => {
  it("removes folders untouched for longer than the cutoff and keeps the rest", () => {
    const root = tempDir();
    const [old, fresh, looseFile] = [join(root, "factorify-job-old"), join(root, "factorify-job-fresh"), join(root, "notes.txt")];
    mkdirSync(old);
    mkdirSync(fresh);
    writeFileSync(join(old, "draft.md"), "x");
    writeFileSync(looseFile, "keep");
    age(join(old, "draft.md"), old, looseFile);

    const removed = sweepStaleScratch([root, join(root, "missing")], SCRATCH_MAX_AGE_MS, now);

    expect(removed).toEqual([old]);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(looseFile)).toBe(true);
  });

  it("keeps an old folder that has a recently changed file inside", () => {
    const root = tempDir();
    const ws = join(root, "run_active");
    mkdirSync(join(ws, "nested"), { recursive: true });
    writeFileSync(join(ws, "nested", "session.json"), "{}");
    age(join(ws, "nested"), ws);

    expect(sweepStaleScratch([root], SCRATCH_MAX_AGE_MS, now)).toEqual([]);
    expect(existsSync(ws)).toBe(true);
  });

  it.each(["nowhere", "in-use"])("goes by a link itself and not by what it leads to: %s", (target) => {
    const elsewhere = tempDir();
    writeFileSync(join(elsewhere, "in-use"), "just changed");
    const root = tempDir();
    const old = join(root, "run_old");
    mkdirSync(old);
    symlinkSync(join(elsewhere, target), join(old, "link"));
    age(join(old, "link"), old);

    expect(sweepStaleScratch([root], SCRATCH_MAX_AGE_MS, now)).toEqual([old]);
    expect(existsSync(join(elsewhere, "in-use"))).toBe(true);
  });
});
