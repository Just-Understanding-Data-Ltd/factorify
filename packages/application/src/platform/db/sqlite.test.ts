import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { tempDir } from "@factorify/testing/testing";
import { openTestDb } from "../testing";
import { SCHEMA_VERSION } from "./migrations";
import { type SqliteDb, tablesOf } from "./sqlite";

const dbFile = () => join(tempDir(), "control-plane.db");

const pragma = (db: SqliteDb, name: string) => db.raw.prepare(`PRAGMA ${name}`).get()?.[name];

describe("the control plane's database file", () => {
  // @spec INV-DUR-034
  it("writes each commit through to the disk", async () => {
    const db = await Effect.runPromise(openTestDb(dbFile()));
    expect(["journal_mode", "synchronous", "fullfsync"].map((name) => pragma(db, name))).toEqual(["wal", 2, 1]);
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

  it("says which tables it has, also while it is in use or after its program was killed", async () => {
    const path = dbFile();
    const tables = () => Effect.runPromise(tablesOf(path));
    expect([await tables(), existsSync(path)]).toEqual([undefined, false]);
    const db = await Effect.runPromise(openTestDb(path));
    expect(await tables()).toBe(SCHEMA_VERSION);
    // What was written last is only in the file beside it then.
    db.raw.exec("PRAGMA user_version = 7");
    const killed = dbFile();
    for (const end of ["", "-wal"]) copyFileSync(`${path}${end}`, `${killed}${end}`);
    expect(await Effect.runPromise(tablesOf(killed))).toBe(7);
  });

  it("is copied and checked while other work goes on", async () => {
    const db = await Effect.runPromise(openTestDb(dbFile()));
    db.raw.exec("CREATE TABLE much (id INTEGER PRIMARY KEY, word TEXT); CREATE INDEX words ON much (word)");
    db.raw.exec("WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300000) INSERT INTO much SELECT i, hex(i * 7919) FROM n");
    const copy = join(tempDir(), "copy.db");

    const before = performance.eventLoopUtilization();
    const made = await Effect.runPromise(db.vacuumBackup(copy));
    // How much of that time this thread, which answers the workers, was held up.
    const busy = performance.eventLoopUtilization(before).utilization;

    expect(made).toEqual({ destPath: copy, integrityOk: true });
    expect(busy).toBeLessThan(0.5);
    const kept = await Effect.runPromise(openTestDb(copy));
    expect(kept.raw.prepare("SELECT COUNT(*) AS n FROM much").get()).toEqual({ n: 300_000 });
  });

  it("can be copied by the program that keeps all others out, and in memory", async () => {
    const alone = await Effect.runPromise(openTestDb(dbFile()));
    await Effect.runPromise(alone.takeAlone());
    for (const db of [alone, await Effect.runPromise(openTestDb(":memory:"))]) {
      const copy = join(tempDir(), "copy.db");
      expect(await Effect.runPromise(db.vacuumBackup(copy))).toEqual({ destPath: copy, integrityOk: true });
    }
  });

  it("says so when the copy cannot be made, or is damaged", async () => {
    const db = await Effect.runPromise(openTestDb(dbFile()));
    const folder = tempDir();
    expect(await Effect.runPromise(Effect.flip(db.vacuumBackup(folder)))).toMatchObject({ _tag: "ControlPlaneError", code: "db_error" });
    db.raw.enableDefensive(false);
    db.raw.exec("CREATE TABLE one (word TEXT); INSERT INTO one VALUES (NULL); PRAGMA writable_schema = ON");
    db.raw.exec("UPDATE sqlite_schema SET sql = 'CREATE TABLE one (word TEXT NOT NULL)' WHERE name = 'one'");
    expect(await Effect.runPromise(db.vacuumBackup(join(folder, "copy.db")))).toMatchObject({ integrityOk: false });
  });
});
