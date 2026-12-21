import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../../../..");

/** The one module allowed to write factory_runs.status: the run state machine. */
const STATE_MACHINE = "packages/domains/factory-runs/src/run-state-machine.ts";

/**
 * Modules that still write factory_runs.status with raw SQL instead of transitionRun. The list may
 * only shrink: the task-dispatch slices move claim, release, reclaim and completion onto the state
 * machine and take their files off it. Never add a file.
 */
const LEGACY_RAW_STATUS_WRITERS: ReadonlyArray<string> = [
];

const SCANNED_DIRS = ["apps", "packages", "scripts", "verticals"];
const SKIPPED_DIRS = new Set(["node_modules", "dist", "build", "coverage", ".turbo", ".wrangler"]);
const SOURCE = /\.(?:[cm]?[jt]s|tsx)$/;
const TEST = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

/**
 * An UPDATE of factory_runs whose SET clause (everything up to WHERE, RETURNING or the end of the
 * string) assigns status. The control-plane factory_runs table has no Drizzle declaration, so SQL
 * is the only way to write it; a status in a WHERE clause is a condition, not a write.
 */
const UPDATE_SET = /UPDATE\s+factory_runs\s+SET\s+([\s\S]*?)(?=\bWHERE\b|\bRETURNING\b|`|$)/gi;
const ASSIGNS_STATUS = /(?:^|[\s,(])status\s*=/i;

const writesRunStatus = (text: string): boolean =>
  [...text.matchAll(UPDATE_SET)].some((match) => ASSIGNS_STATUS.test(match[1] ?? ""));

const sourceFiles = (dir: string): ReadonlyArray<string> =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) {
      return SKIPPED_DIRS.has(entry.name) || entry.name.startsWith(".") ? [] : sourceFiles(join(dir, entry.name));
    }
    return SOURCE.test(entry.name) && !TEST.test(entry.name) ? [join(dir, entry.name)] : [];
  });

const rawStatusWriters = (): ReadonlyArray<string> =>
  SCANNED_DIRS.flatMap((dir) => sourceFiles(join(root, dir)))
    .filter((file) => writesRunStatus(readFileSync(file, "utf8")))
    .map((file) => relative(root, file))
    .sort();

describe("factory_runs.status writers", () => {
  const writers = rawStatusWriters();

  it("recognises a status assignment, and not a status condition", () => {
    expect(writesRunStatus("UPDATE factory_runs\n  SET priority = 'high',\n      status = 'queued'\n  WHERE id = ?")).toBe(true);
    expect(writesRunStatus("UPDATE factory_runs SET status = ${to}, updated_at = ${at}")).toBe(true);
    expect(writesRunStatus("UPDATE factory_runs SET lease_expires_at = ? WHERE id = ? AND status = 'running'")).toBe(false);
    expect(writesRunStatus("UPDATE factory_runs SET last_status_note = ? WHERE id = ?")).toBe(false);
    expect(writers).toContain(STATE_MACHINE);
  });

  // @spec INV-DUR-004
  it("finds no raw factory_runs status write outside the run state machine and the shrinking legacy list", () => {
    expect(writers.filter((file) => file !== STATE_MACHINE && !LEGACY_RAW_STATUS_WRITERS.includes(file))).toEqual([]);
  });

  // @spec INV-DUR-004
  it("lists only legacy writers that still write status raw, so the list can only shrink", () => {
    for (const file of LEGACY_RAW_STATUS_WRITERS) {
      expect(writers, `${file} no longer writes factory_runs.status raw: remove it from the list`).toContain(file);
    }
  });
});
