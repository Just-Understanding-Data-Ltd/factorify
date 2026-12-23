import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../../../..");

/** The one module allowed to write factory_runs.status: the run state machine. */
const STATE_MACHINE = "packages/domains/factory-runs/src/run-state-machine.ts";

const SCANNED_DIRS = ["apps", "packages", "verticals"];
const SKIPPED_DIRS = new Set(["node_modules", "dist", "build", "coverage"]);
const SOURCE = /\.(?:[cm]?[jt]s|tsx)$/;
const TEST = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

/**
 * An UPDATE of factory_runs whose SET clause (everything up to WHERE, RETURNING or the end of the
 * string) assigns status. A status in a WHERE clause is a condition, not a write.
 */
const UPDATE_SET = /UPDATE\s+factory_runs\s+SET\s+([\s\S]*?)(?=\bWHERE\b|\bRETURNING\b|`|$)/gi;
const ASSIGNS_STATUS = /(?:^|[\s,(])status\s*=/i;

/** The same through Drizzle: an update, or an insert that updates the row it finds. */
const DRIZZLE_SET = /\.update\(factoryRuns\)\s*\.set\(|\.insert\(factoryRuns\)[^;]*?\.onConflictDoUpdate\([^;]*?\bset:\s*/g;
const COLUMN_STATUS = /[{,]\s*(?:status\b|\.\.\.)/;

/** The object literal that `text` begins with, or "" when it begins with anything else. */
const literalAt = (text: string): string => {
  let depth = 0;
  for (const [at, char] of [...text].entries()) {
    if (char === "{") depth += 1;
    if (char === "}") depth -= 1;
    if (depth === 0) return text.slice(0, at + 1).trim();
  }
  return "";
};

/** Columns that are not written out may hold a status, so they count as one. */
const setsStatus = (text: string): boolean => {
  const columns = literalAt(text.trimStart());
  return !columns.startsWith("{") || COLUMN_STATUS.test(columns);
};

const writesRunStatus = (text: string): boolean =>
  [...text.matchAll(UPDATE_SET)].some((match) => ASSIGNS_STATUS.test(match[1] ?? "")) ||
  [...text.matchAll(DRIZZLE_SET)].some((match) => setsStatus(text.slice(match.index + match[0].length)));

const sourceFiles = (dir: string): ReadonlyArray<string> =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) {
      return SKIPPED_DIRS.has(entry.name) || entry.name.startsWith(".") ? [] : sourceFiles(join(dir, entry.name));
    }
    return SOURCE.test(entry.name) && !TEST.test(entry.name) ? [join(dir, entry.name)] : [];
  });

const statusWriters = (): ReadonlyArray<string> =>
  SCANNED_DIRS.flatMap((dir) => sourceFiles(join(root, dir)))
    .filter((file) => writesRunStatus(readFileSync(file, "utf8")))
    .map((file) => relative(root, file))
    .sort();

describe("factory_runs.status writers", () => {
  it("recognises a status assignment, and not a status condition", () => {
    expect(writesRunStatus("UPDATE factory_runs\n  SET priority = 'high',\n      status = 'queued'\n  WHERE id = ?")).toBe(true);
    expect(writesRunStatus("UPDATE factory_runs SET status = ${to}, updated_at = ${at}")).toBe(true);
    expect(writesRunStatus("UPDATE factory_runs SET lease_expires_at = ? WHERE id = ? AND status = 'running'")).toBe(false);
    expect(writesRunStatus("UPDATE factory_runs SET last_status_note = ? WHERE id = ?")).toBe(false);
  });

  it("recognises the same through Drizzle, and columns that it cannot see", () => {
    const update = (columns: string) => `tx.update(factoryRuns)\n  .set(${columns})\n  .where(eq(factoryRuns.status, "running")).run();`;
    expect(writesRunStatus(update('{ priority: "high", status: "queued" }'))).toBe(true);
    expect(writesRunStatus(update("{ status, updated_at: at }"))).toBe(true);
    expect(writesRunStatus(update("{ ...patch, updated_at: at }"))).toBe(true);
    expect(writesRunStatus(update("patch"))).toBe(true);
    expect(writesRunStatus(update('{ priority: "high", last_error: null }'))).toBe(false);
    expect(writesRunStatus(update("{ cost_millicents: sql`${factoryRuns.cost_millicents} + ${cost}` }"))).toBe(false);
    const upsert = (columns: string) => `tx.insert(factoryRuns).values(row).onConflictDoUpdate({ target: factoryRuns.id, set: ${columns} }).run();`;
    expect(writesRunStatus(upsert('{ status: "queued" }'))).toBe(true);
    expect(writesRunStatus(upsert("{ title: row.title }"))).toBe(false);
    expect(writesRunStatus('tx.insert(factoryRuns).values({ ...row, status: "queued" }).run(); const set = { status };')).toBe(false);
  });

  // @spec INV-DUR-004
  it("are the run state machine and nothing else", () => {
    expect(statusWriters()).toEqual([STATE_MACHINE]);
  });
});
