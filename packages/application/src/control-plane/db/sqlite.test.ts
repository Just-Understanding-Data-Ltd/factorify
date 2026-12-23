import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { openTestDb } from "../use-cases/testing";
import { SCHEMA_VERSION } from "./migrations";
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

  it("undoes a transaction that fails, also when SQLite has ended it, and says what went wrong", async () => {
    const db = await Effect.runPromise(openSqliteDb(":memory:"));
    db.raw.exec(`CREATE TABLE t (id TEXT PRIMARY KEY);
      CREATE TRIGGER full BEFORE INSERT ON t WHEN NEW.id = 'last' BEGIN SELECT RAISE(ROLLBACK, 'disk is full'); END`);
    const insert = (...ids: ReadonlyArray<string>) =>
      db.withImmediateTx(() => ids.forEach((id) => db.raw.prepare("INSERT INTO t VALUES (?)").run(id)));
    expect(await Effect.runPromise(Effect.flip(insert("a", "last")))).toMatchObject({ code: "db_error", message: "SQLite tx failed: disk is full" });
    expect(await Effect.runPromise(Effect.flip(insert("a", "a")))).toMatchObject({ code: "conflict", message: "Already exists (t.id)" });
    await Effect.runPromise(insert("b"));
    expect(db.raw.prepare("SELECT id FROM t").all()).toEqual([{ id: "b" }]);
    await Effect.runPromise(db.close());
  });

  // @spec INV-DUR-035
  it("is refused when a newer version wrote it, and stays as it was", async () => {
    const path = dbFile();
    const newer = await Effect.runPromise(openTestDb(path));
    newer.raw.exec(`CREATE TABLE of_the_newer_version (id TEXT); PRAGMA user_version = ${SCHEMA_VERSION + 1}; PRAGMA journal_mode = DELETE;`);
    await Effect.runPromise(newer.close());
    const before = readFileSync(path);

    const refused = await Effect.runPromise(Effect.flip(openTestDb(path)));

    expect(refused).toMatchObject({ _tag: "ControlPlaneError", code: "db_error" });
    expect(refused.message).toContain(`version ${SCHEMA_VERSION + 1}`);
    expect(refused.message).toContain(`version ${SCHEMA_VERSION}`);
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  // @spec INV-DUR-035
  it("is brought up to date and given the version when it has none", async () => {
    const path = dbFile();
    const old = await Effect.runPromise(openTestDb(path));
    old.raw.exec(`DROP TABLE service_accounts; PRAGMA user_version = 0`);
    await Effect.runPromise(old.close());
    for (const _ of ["once", "again"]) {
      const db = await Effect.runPromise(openTestDb(path));
      expect(pragma(db, "user_version")).toBe(SCHEMA_VERSION);
      expect(db.raw.prepare(`SELECT COUNT(*) AS n FROM service_accounts`).get()).toEqual({ n: 0 });
      await Effect.runPromise(db.close());
    }
  });
});
