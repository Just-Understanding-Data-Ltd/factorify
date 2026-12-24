/** When the database is copied to R2, what arrives there and which copies stay, on a real database with an R2 on localhost. */
import { copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import { Clock, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { defaultFactorifyConfig, type FactorifyConfig } from "@factorify/config";
import { factoryEvents } from "@domains/factory-runs/schema";
import { createFactoryEventsFactory } from "@domains/factory-runs/testing";
import { fakeR2Config, must, openFakeR2, run, tempDir } from "@factorify/testing/testing";
import { type BackupRunner, copyDatabaseFile, newestBackup, runDatabaseBackups } from "./backup";
import type { SqliteDb } from "../platform/db/sqlite";
import { refuse } from "../platform/use-case";
import { addQueue, fixedConfigStore, openTestDb, openUseCaseTestDeps } from "../platform/testing";

type Backups = Partial<FactorifyConfig["backups"]>;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const openPlane = (backups: Backups, options: Parameters<typeof openUseCaseTestDeps>[1] = {}) =>
  openUseCaseTestDeps(fixedConfigStore({ ...defaultFactorifyConfig, backups: { ...defaultFactorifyConfig.backups, ...backups } }), options);

/** The database says that a copy of it was made then, unless the event is of another kind. */
const noteCopy = (db: SqliteDb, at: number, r2Key: string, event_type = "backup_completed") => {
  const row = { event_type, occurred_at: new Date(at).toISOString(), payload_json: JSON.stringify({ r2Key }) };
  db.orm.insert(factoryEvents).values(createFactoryEventsFactory(row)).run();
};

describe("how often the database is copied to R2", () => {
  const HOUR = 3_600_000;
  const START = Date.parse("2026-12-23T09:00:00.000Z");
  const IN_R2 = "backups/sqlite/factorify-x.db";

  /** A control plane whose copies are only noted, so that days may go by in a moment. */
  const setUp = (backups: Backups = {}, r2: { readonly r2Config?: typeof fakeR2Config } = { r2Config: fakeR2Config }) => Effect.gen(function* () {
    const { db, deps } = yield* openPlane(backups, r2);
    /** How many whole hours after the start each copy was asked for. */
    const askedAt: Array<number> = [];
    const behaviour = { fails: false };
    const wasMade = (at: number, r2Key = IN_R2) => noteCopy(db, at, r2Key);
    const backup: BackupRunner = () =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        askedAt.push(Math.floor((now - START) / HOUR));
        if (behaviour.fails) return yield* refuse("external_error", "R2 is away");
        wasMade(now);
        return { ok: true, integrityOk: true, r2Key: IN_R2, localPath: null, prunedCount: 0 } as const;
      });
    /** Starts the control plane for each of these stretches of time, and stops it after it. */
    const runFor = (...hours: ReadonlyArray<number>) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START);
        for (const stretch of hours) {
          const loop = yield* Effect.forkChild(runDatabaseBackups({ ...deps, backup }));
          yield* TestClock.adjust(`${stretch} hours`);
          yield* Fiber.interrupt(loop);
        }
      });
    return { askedAt, behaviour, wasMade, runFor };
  });

  // @spec INV-DUR-060
  it.effect("is soon after the start and then once a day, unless the settings say otherwise", () => Effect.gen(function* () {
    const daily = yield* setUp();
    yield* daily.runFor(49);
    const often = yield* setUp({ everyHours: 6 });
    yield* often.runFor(20);
    expect([daily.askedAt, often.askedAt]).toEqual([[0, 24, 48], [0, 6, 12, 18]]);
  }));

  // @spec INV-DUR-060
  it.effect("counts from the newest copy and not from the start, so restarts neither put one off nor add one", () => Effect.gen(function* () {
    const t = yield* setUp();
    t.wasMade(START - 14 * HOUR);
    yield* t.runFor(4, 4, 4, 4);
    expect(t.askedAt).toEqual([10]);
  }));

  // @spec INV-DUR-060
  it.effect("does not wait for a copy that stayed on this disk, or for one dated in the future", () => Effect.gen(function* () {
    const t = yield* setUp();
    t.wasMade(START - 2 * HOUR);
    t.wasMade(START - HOUR, "local");
    t.wasMade(START + 90 * 24 * HOUR);
    yield* t.runFor(20);
    expect(t.askedAt).toEqual([0]);
  }));

  // @spec INV-DUR-060
  it.effect("is tried again after an hour when it failed, however rare they are", () => Effect.gen(function* () {
    const t = yield* setUp({ everyHours: 168 });
    t.behaviour.fails = true;
    yield* t.runFor(3);
    expect(t.askedAt).toEqual([0, 1, 2]);
  }));

  // @spec INV-DUR-060
  it.effect("is never by itself at 0, or without R2", () => Effect.gen(function* () {
    const off = yield* setUp({ everyHours: 0 });
    yield* off.runFor(50);
    const noR2 = yield* setUp({}, {});
    yield* noR2.runFor(50);
    expect([off.askedAt, noR2.askedAt]).toEqual([[], []]);
  }));
});

describe("a copy of the database in R2", () => {
  const OLD = ["01", "02", "03"].map((day) => ({ key: `backups/sqlite/factorify-2026-01-${day}.db`, at: `2026-01-${day}T12:00:00.000Z` }));

  const openR2 = async () => {
    const r2 = await openFakeR2();
    vi.stubGlobal("fetch", r2.fetch);
    return r2;
  };
  /** A control plane that has made three copies before. */
  const setUp = (backups: Backups = {}) => Effect.gen(function* () {
    const r2 = yield* Effect.promise(() => openR2());
    const plane = yield* openPlane(backups, { r2Config: fakeR2Config });
    for (const { key, at } of OLD) {
      r2.store(key, Buffer.from("an old copy"), at);
      noteCopy(plane.db, Date.parse(at), key);
    }
    return { r2, ...plane };
  });

  it.effect("opens, and gets more time to arrive the larger it is", () => Effect.gen(function* () {
    const { r2, db, deps } = yield* setUp();
    yield* addQueue(deps, "kept-in-the-copy", 3);
    db.raw.exec("CREATE TABLE filler AS SELECT zeroblob(4000000) AS bytes");
    const timeouts = vi.spyOn(AbortSignal, "timeout");
    const { r2Key, localPath } = yield* deps.backup("test");
    expect(r2Key).toMatch(/^backups\/sqlite\/factorify-[\dTZ-]+\.db$/);
    expect(localPath).toBeNull();
    expect(Math.max(...timeouts.mock.calls.map(([ms]) => ms))).toBeGreaterThan(60_000 + 4_000_000 / 500);

    const copy = join(tempDir(), "copy.db");
    writeFileSync(copy, must(r2.objects.get(r2Key ?? ""), "the stored copy"));
    const restored = yield* openTestDb(copy);
    expect(restored.raw.prepare("SELECT id FROM queues WHERE id = 'kept-in-the-copy'").get()).toBeDefined();
    expect(yield* newestBackup(deps, new Date())).toMatchObject({ isInR2: true });
  }));

  // @spec INV-DUR-060
  it.effect("takes the place of the oldest, so that as many stay as [backups] says, and of nothing that it did not make", () => Effect.gen(function* () {
    const { r2, db, deps } = yield* setUp({ keepLatest: 2 });
    const others = ["backups/sqlite/before-the-big-change.db", "backups/sqlite/factorify-2020-01-01T00-00-00-000Z.db", "backups/sqlite/read-me.txt", "runs/r1/attempt-1/export.db"];
    for (const key of others) r2.store(key, Buffer.from("somebody else's"), "2020-01-01T00:00:00.000Z");
    r2.store("backups/sqlite/factorify-2030-01-01T00-00-00-000Z.db", Buffer.from("somebody else's"), "2030-01-01T00:00:00.000Z");
    others.push("backups/sqlite/factorify-2030-01-01T00-00-00-000Z.db");
    // Workers may send events too, but not the one that says a copy was made.
    for (const key of others) noteCopy(db, Date.now(), key, "attachment_uploaded");
    const { r2Key, prunedCount } = yield* deps.backup("test");
    expect(prunedCount).toBe(2);
    expect([...r2.objects.keys()].sort()).toEqual([...others, must(OLD[2], "the newest old copy").key, must(r2Key, "its key")].sort());
  }));

  // @spec INV-DUR-060
  it.effect("leaves the others when one of them was put back, or when the database is new", () => Effect.gen(function* () {
    const r2 = yield* Effect.promise(() => openR2());
    const dir = tempDir();
    /** Start a control plane on this database, have it make a copy, and stop it. */
    const copyOf = (name: string) => Effect.gen(function* () {
      const { db, deps } = yield* openPlane({ keepLatest: 2 }, { dbPath: join(dir, name), r2Config: fakeR2Config });
      const { r2Key } = yield* deps.backup("test");
      yield* db.close();
      return must(r2Key, "its key");
    });
    const [, second, third] = [yield* copyOf("factorify.db"), yield* copyOf("factorify.db"), yield* copyOf("factorify.db")];
    expect([...r2.objects.keys()]).toEqual([second, third]);

    writeFileSync(join(dir, "put-back.db"), must(r2.objects.get(third), "the newest copy"));
    const kept = [second, third, yield* copyOf("put-back.db"), yield* copyOf("new.db")];
    expect([...r2.objects.keys()]).toEqual(kept);
    // From here on it knows of two copies, and makes a third.
    const next = yield* copyOf("put-back.db");
    expect([...r2.objects.keys()]).toEqual([...kept.slice(1), next]);
  }));

  it.effect("counts only the old copies that it could delete", () => Effect.gen(function* () {
    const { r2, deps } = yield* setUp({ keepLatest: 1 });
    // R2 answers 404 for one that is gone already, which is as good as deleted.
    r2.behaviour.refuse = (method, key) => (method === "DELETE" ? (key === OLD[0]?.key ? 503 : 404) : undefined);
    expect((yield* deps.backup("test")).prunedCount).toBe(2);
    // It does not say which are there. The new one has arrived all the same.
    r2.behaviour.refuse = (method) => (method === "GET" ? 403 : undefined);
    expect(yield* deps.backup("test")).toMatchObject({ ok: true, prunedCount: 0 });
  }));

  // @spec INV-DUR-060
  it.effect("leaves the older ones and does not count when it did not arrive, or is not sound", () => Effect.gen(function* () {
    const { r2, db, deps } = yield* setUp({ keepLatest: 1 });
    r2.behaviour.refuse = (method) => (method === "PUT" ? 503 : undefined);
    expect(yield* Effect.flip(deps.backup("test"))).toMatchObject({ code: "external_error", message: "R2 PUT returned HTTP 503" });
    r2.behaviour.refuse = undefined;
    vi.spyOn(db, "vacuumBackup").mockReturnValueOnce(Effect.succeed({ destPath: "", integrityOk: false }));
    expect(yield* Effect.flip(deps.backup("test"))).toMatchObject({ code: "db_error", message: "SQLite PRAGMA integrity_check failed on snapshot" });
    expect([...r2.objects.keys()]).toEqual(OLD.map(({ key }) => key));
    expect(yield* newestBackup(deps, new Date())).toMatchObject({ at: OLD[2]?.at });
  }));
});

describe("a copy of the database that is being made", () => {
  /** A control plane with a database on the disk, and the folder in which its copies are made. */
  const setUp = (options: { readonly r2Config?: typeof fakeR2Config } = {}) => Effect.gen(function* () {
    const dir = tempDir();
    const { db, deps } = yield* openPlane({}, { dbPath: join(dir, "factorify.db"), ...options });
    return { db, deps, backups: join(dir, "backups"), making: join(dirname(db.path), ".factorify.db.part") };
  });

  // @spec INV-DUR-061
  it.effect("is the only one, and leaves nothing beside the database, also of one that was cut short", () => Effect.gen(function* () {
    const r2 = yield* Effect.promise(() => openFakeR2());
    vi.stubGlobal("fetch", r2.fetch);
    let answer = (): void => undefined;
    r2.behaviour.hold = new Promise((done) => {
      answer = done;
    });
    const { deps, making } = yield* setUp({ r2Config: fakeR2Config });
    mkdirSync(making);
    writeFileSync(join(making, "factorify-old.db"), "half a copy, from when the control plane was killed");

    const first = run(deps.backup("one"));
    yield* Effect.promise(() => vi.waitFor(() => expect(r2.uploads()).toHaveLength(1)));
    expect(readdirSync(making)).toEqual([basename(must(r2.uploads()[0], "what is sent"))]);
    expect(yield* Effect.flip(deps.backup("two"))).toMatchObject({ code: "conflict", message: "SQLite backup already in progress" });
    answer();
    yield* Effect.promise(() => first);
    expect(existsSync(making)).toBe(false);
    r2.behaviour.refuse = (method) => (method === "PUT" ? 503 : undefined);
    expect(yield* Effect.flip(deps.backup("three"))).toMatchObject({ message: "R2 PUT returned HTTP 503" });
    expect(existsSync(making)).toBe(false);
  }));

  // @spec INV-DUR-061
  it.effect("stays on this disk without R2, with the newest 23 before it, and beside whatever else is there", () => Effect.gen(function* () {
    const { deps, backups, making } = yield* setUp();
    mkdirSync(backups);
    const older = Array.from({ length: 25 }, (_, n) => `factorify-2026-01-01T00-00-${n + 10}-000Z.db`);
    const others = ["factorify-2.0-before.db", "notes.db"];
    for (const name of [...older, ...others, ".0b1c.part"]) writeFileSync(join(backups, name), "x");
    const { localPath, prunedCount } = yield* deps.backup("test");
    expect(readdirSync(backups).sort()).toEqual([...older.slice(2), ...others, basename(must(localPath, "where it is"))].sort());
    expect([prunedCount, existsSync(making)]).toEqual([2, false]);
  }));

  // @spec INV-DUR-061
  it.effect("stays also when the clock was ahead for the 24 before it", () => Effect.gen(function* () {
    const { deps, backups } = yield* setUp();
    mkdirSync(backups);
    for (let n = 10; n < 34; n += 1) writeFileSync(join(backups, `factorify-2036-01-01T00-00-${n}-000Z.db`), "x");
    const { localPath } = yield* deps.backup("test");
    expect(readdirSync(backups)).toHaveLength(24);
    expect(existsSync(must(localPath, "where it is"))).toBe(true);
  }));

  // @spec INV-DUR-061
  it.effect("can be made without the control plane, also after that was killed, and lies where that keeps its own", () => Effect.gen(function* () {
    const { db } = yield* setUp();
    db.raw.exec("CREATE TABLE notes (word TEXT); INSERT INTO notes VALUES ('last')");
    const killed = join(tempDir(), "factorify.db");
    // What was written last is only in the file beside it then.
    for (const end of ["", "-wal"]) copyFileSync(`${db.path}${end}`, `${killed}${end}`);
    for (const path of [db.path, killed]) {
      const copy = yield* copyDatabaseFile(path);
      expect([dirname(copy), existsSync(join(dirname(path), ".factorify.db.part"))]).toEqual([join(dirname(path), "backups"), false]);
      expect((yield* openTestDb(copy)).raw.prepare("SELECT word FROM notes").all()).toEqual([{ word: "last" }]);
    }
    expect(yield* Effect.flip(copyDatabaseFile(join(tempDir(), "absent.db")))).toMatchObject({ code: "db_error" });
  }));
});
