import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { openSqliteDb, type SqliteDb } from "./sqlite";

const dirs: Array<string> = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const dbFile = () => {
  const dir = mkdtempSync(join(tmpdir(), "factorify-sqlite-"));
  dirs.push(dir);
  return join(dir, "control-plane.db");
};

const pragma = (db: SqliteDb, name: string) => db.raw.prepare(`PRAGMA ${name}`).get()?.[name];

describe("the control plane's database file", () => {
  // @spec INV-DUR-034
  it("writes each commit through to the disk", async () => {
    const db = await Effect.runPromise(openSqliteDb(dbFile()));
    expect(["journal_mode", "synchronous", "fullfsync"].map((name) => pragma(db, name))).toEqual(["wal", 2, 1]);
    await Effect.runPromise(db.close());
  });
});
