/** When the database is copied to R2, what arrives there and which copies stay, on a real database with an R2 on localhost. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Clock, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type FactorifyConfig, mergeFactorifyConfig } from "@factorify/config";
import { factoryEvents } from "@domains/factory-runs/schema";
import { createFactoryEventsFactory } from "@domains/factory-runs/testing";
import { failureOf, fakeR2Config, must, openFakeR2, run, tempDir } from "@factorify/testing/testing";
import { type BackupRunner, newestBackup, runDatabaseBackups } from "./backup";
import { refuse } from "../platform/use-case";
import { addQueue, fixedConfigStore, openTestDb, openUseCaseTestDeps } from "../platform/testing";

type Backups = Partial<FactorifyConfig["backups"]>;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const openPlane = (backups: Backups, options: Parameters<typeof openUseCaseTestDeps>[1] = {}) =>
  run(openUseCaseTestDeps(fixedConfigStore(mergeFactorifyConfig({ backups })), options));

describe("how often the database is copied to R2", () => {
  const HOUR = 3_600_000;
  const START = Date.parse("2026-12-23T09:00:00.000Z");
  const IN_R2 = "backups/sqlite/factorify-x.db";

  /** A control plane whose copies are only noted, so that days may go by in a moment. */
  const setUp = async (backups: Backups = {}, r2: { readonly r2Config?: typeof fakeR2Config } = { r2Config: fakeR2Config }) => {
    const { db, deps } = await openPlane(backups, r2);
    /** How many whole hours after the start each copy was asked for. */
    const askedAt: Array<number> = [];
    const behaviour = { fails: false };
    const wasMade = (at: number, r2Key = IN_R2) => {
      const row = { event_type: "backup_completed", occurred_at: new Date(at).toISOString(), payload_json: JSON.stringify({ r2Key }) };
      db.orm.insert(factoryEvents).values(createFactoryEventsFactory(row)).run();
    };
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
      Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(START);
          for (const stretch of hours) {
            const loop = yield* Effect.forkChild(runDatabaseBackups({ ...deps, backup }));
            yield* TestClock.adjust(`${stretch} hours`);
            yield* Fiber.interrupt(loop);
          }
        }).pipe(Effect.provide(TestClock.layer())),
      );
    return { askedAt, behaviour, wasMade, runFor };
  };

  // @spec INV-DUR-060
  it("is soon after the start and then once a day, unless the settings say otherwise", async () => {
    const daily = await setUp();
    await daily.runFor(49);
    const often = await setUp({ everyHours: 6 });
    await often.runFor(20);
    expect([daily.askedAt, often.askedAt]).toEqual([[0, 24, 48], [0, 6, 12, 18]]);
  });

  // @spec INV-DUR-060
  it("counts from the newest copy and not from the start, so restarts neither put one off nor add one", async () => {
    const t = await setUp();
    t.wasMade(START - 14 * HOUR);
    await t.runFor(4, 4, 4, 4);
    expect(t.askedAt).toEqual([10]);
  });

  // @spec INV-DUR-060
  it("does not wait for a copy that stayed on this disk, or for one dated in the future", async () => {
    const t = await setUp();
    t.wasMade(START - 2 * HOUR);
    t.wasMade(START - HOUR, "local");
    t.wasMade(START + 90 * 24 * HOUR);
    await t.runFor(20);
    expect(t.askedAt).toEqual([0]);
  });

  // @spec INV-DUR-060
  it("is tried again after an hour when it failed, however rare they are", async () => {
    const t = await setUp({ everyHours: 168 });
    t.behaviour.fails = true;
    await t.runFor(3);
    expect(t.askedAt).toEqual([0, 1, 2]);
  });

  // @spec INV-DUR-060
  it("is never by itself at 0, or without R2", async () => {
    const off = await setUp({ everyHours: 0 });
    await off.runFor(50);
    const noR2 = await setUp({}, {});
    await noR2.runFor(50);
    expect([off.askedAt, noR2.askedAt]).toEqual([[], []]);
  });
});

describe("a copy of the database in R2", () => {
  const OLD = ["01", "02", "03"].map((day) => ({ key: `backups/sqlite/factorify-2026-01-${day}.db`, at: `2026-01-${day}T12:00:00.000Z` }));

  /** A control plane with R2, which has three older copies. */
  const setUp = async (backups: Backups = {}) => {
    const r2 = await openFakeR2();
    vi.stubGlobal("fetch", r2.fetch);
    for (const { key, at } of OLD) r2.store(key, Buffer.from("an old copy"), at);
    return { r2, ...(await openPlane(backups, { r2Config: fakeR2Config })) };
  };

  it("opens, and gets more time to arrive the larger it is", async () => {
    const { r2, db, deps } = await setUp();
    await run(addQueue(deps, "kept-in-the-copy", 3));
    db.raw.exec("CREATE TABLE filler AS SELECT zeroblob(4000000) AS bytes");
    const timeouts = vi.spyOn(AbortSignal, "timeout");
    const { r2Key, localPath } = await run(deps.backup("test"));
    expect(r2Key).toMatch(/^backups\/sqlite\/factorify-[\dTZ-]+\.db$/);
    expect(localPath).toBeNull();
    expect(Math.max(...timeouts.mock.calls.map(([ms]) => ms))).toBeGreaterThan(60_000 + 4_000_000 / 500);

    const copy = join(tempDir(), "copy.db");
    writeFileSync(copy, must(r2.objects.get(r2Key ?? ""), "the stored copy"));
    const restored = await run(openTestDb(copy));
    expect(restored.raw.prepare("SELECT id FROM queues WHERE id = 'kept-in-the-copy'").get()).toBeDefined();
    expect(await run(newestBackup(deps, new Date()))).toMatchObject({ isInR2: true });
  });

  // @spec INV-DUR-060
  it("takes the place of the oldest, so that as many stay as [backups] says, and of nothing else", async () => {
    const { r2, deps } = await setUp({ keepLatest: 2 });
    const others = ["backups/sqlite/read-me.txt", "runs/r1/attempt-1/export.db"];
    for (const key of others) r2.store(key, Buffer.from("not a copy"), "2020-01-01T00:00:00.000Z");
    const { r2Key, prunedCount } = await run(deps.backup("test"));
    expect(prunedCount).toBe(2);
    expect([...r2.objects.keys()].sort()).toEqual([...others, must(OLD[2], "the newest old copy").key, must(r2Key, "its key")].sort());
  });

  it("counts only the old copies that it could delete", async () => {
    const { r2, deps } = await setUp({ keepLatest: 1 });
    // R2 answers 404 for one that is gone already, which is as good as deleted.
    r2.behaviour.refuse = (method, key) => (method === "DELETE" ? (key === OLD[0]?.key ? 503 : 404) : undefined);
    expect((await run(deps.backup("test"))).prunedCount).toBe(2);
  });

  // @spec INV-DUR-060
  it("leaves the older ones and does not count when it did not arrive, or is not sound", async () => {
    const { r2, db, deps } = await setUp({ keepLatest: 1 });
    r2.behaviour.refuse = (method) => (method === "PUT" ? 503 : undefined);
    expect(await failureOf(deps.backup("test"))).toMatchObject({ code: "external_error", message: "R2 PUT returned HTTP 503" });
    r2.behaviour.refuse = undefined;
    vi.spyOn(db, "vacuumBackup").mockReturnValueOnce(Effect.succeed({ destPath: "", integrityOk: false }));
    expect(await failureOf(deps.backup("test"))).toMatchObject({ code: "db_error", message: "SQLite PRAGMA integrity_check failed on snapshot" });
    expect([...r2.objects.keys()]).toEqual(OLD.map(({ key }) => key));
    expect(await run(newestBackup(deps, new Date()))).toBeUndefined();
  });
});
