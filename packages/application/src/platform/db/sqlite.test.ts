import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { tempDir } from "@factorify/testing/testing";
import { openTestDb } from "../testing";
import { SCHEMA_VERSION } from "./migrations";
import { type SqliteDb, tablesOf } from "./sqlite";

const dbFile = () => join(tempDir(), "control-plane.db");

const pragma = (db: SqliteDb, name: string) => db.raw.prepare(`PRAGMA ${name}`).get()?.[name];

describe("the control plane's database file", () => {
  // @spec INV-DUR-034
  it.effect("writes each commit through to the disk", () => Effect.gen(function* () {
    const db = yield* openTestDb(dbFile());
    expect(["journal_mode", "synchronous", "fullfsync"].map((name) => pragma(db, name))).toEqual(["wal", 2, 1]);
  }));

  // @spec INV-DUR-035
  it.effect("is refused when a newer version wrote it, and stays as it was", () => Effect.gen(function* () {
    const path = dbFile();
    const newer = yield* openTestDb(path);
    newer.raw.exec(`CREATE TABLE of_the_newer_version (id TEXT); PRAGMA user_version = ${SCHEMA_VERSION + 1}; PRAGMA journal_mode = DELETE;`);
    yield* newer.close();
    const before = readFileSync(path);

    const refused = yield* Effect.flip(openTestDb(path));

    expect(refused).toMatchObject({ _tag: "ControlPlaneError", code: "db_error" });
    expect(refused.message).toContain(`version ${SCHEMA_VERSION + 1}`);
    expect(refused.message).toContain(`version ${SCHEMA_VERSION}`);
    expect(readFileSync(path).equals(before)).toBe(true);
  }));

  // @spec INV-DUR-035
  it.effect("is brought up to date and given the version when it has none", () => Effect.gen(function* () {
    const path = dbFile();
    const old = yield* openTestDb(path);
    old.raw.exec(`DROP TABLE service_accounts; PRAGMA user_version = 0`);
    yield* old.close();
    for (const _ of ["once", "again"]) {
      const db = yield* openTestDb(path);
      expect(pragma(db, "user_version")).toBe(SCHEMA_VERSION);
      expect(db.raw.prepare(`SELECT COUNT(*) AS n FROM service_accounts`).get()).toEqual({ n: 0 });
      yield* db.close();
    }
  }));

  it.effect("says which tables it has, also while it is in use or after its program was killed", () => Effect.gen(function* () {
    const path = dbFile();
    const tables = () => tablesOf(path);
    expect([yield* tables(), existsSync(path)]).toEqual([undefined, false]);
    const db = yield* openTestDb(path);
    expect(yield* tables()).toBe(SCHEMA_VERSION);
    // What was written last is only in the file beside it then.
    db.raw.exec("PRAGMA user_version = 7");
    const killed = dbFile();
    for (const end of ["", "-wal"]) copyFileSync(`${path}${end}`, `${killed}${end}`);
    expect(yield* tablesOf(killed)).toBe(7);
  }));

  it.effect("is copied and checked while other work goes on", () => Effect.gen(function* () {
    const db = yield* openTestDb(dbFile());
    db.raw.exec("CREATE TABLE much (id INTEGER PRIMARY KEY, word TEXT); CREATE INDEX words ON much (word)");
    db.raw.exec("WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300000) INSERT INTO much SELECT i, hex(i * 7919) FROM n");
    const copy = join(tempDir(), "copy.db");

    const before = performance.eventLoopUtilization();
    const made = yield* db.vacuumBackup(copy);
    // How much of that time this thread, which answers the workers, was held up.
    const busy = performance.eventLoopUtilization(before).utilization;

    expect(made).toEqual({ destPath: copy, integrityOk: true });
    expect(busy).toBeLessThan(0.5);
    const kept = yield* openTestDb(copy);
    expect(kept.raw.prepare("SELECT COUNT(*) AS n FROM much").get()).toEqual({ n: 300_000 });
  }));

  it.effect("can be copied by the program that keeps all others out, and in memory", () => Effect.gen(function* () {
    const alone = yield* openTestDb(dbFile());
    yield* alone.takeAlone();
    for (const db of [alone, yield* openTestDb(":memory:")]) {
      const copy = join(tempDir(), "copy.db");
      expect(yield* db.vacuumBackup(copy)).toEqual({ destPath: copy, integrityOk: true });
    }
  }));

  it.effect("says so when the copy cannot be made, or is damaged", () => Effect.gen(function* () {
    const db = yield* openTestDb(dbFile());
    const folder = tempDir();
    expect(yield* Effect.flip(db.vacuumBackup(folder))).toMatchObject({ _tag: "ControlPlaneError", code: "db_error" });
    db.raw.enableDefensive(false);
    db.raw.exec("CREATE TABLE one (word TEXT); INSERT INTO one VALUES (NULL); PRAGMA writable_schema = ON");
    db.raw.exec("UPDATE sqlite_schema SET sql = 'CREATE TABLE one (word TEXT NOT NULL)' WHERE name = 'one'");
    expect(yield* db.vacuumBackup(join(folder, "copy.db"))).toMatchObject({ integrityOk: false });
  }));
});
