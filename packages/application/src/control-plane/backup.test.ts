/** When the database is copied to R2 and which copies stay, on a real database with an R2 on localhost. */
import { DatabaseSync } from "node:sqlite";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Clock, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultFactorifyConfig, type FactorifyConfig } from "@factorify/config";
import { fakeR2Config, openFakeR2, tempDir } from "@factorify/testing/testing";
import { makeBackupRunner, runDatabaseBackups } from "./backup";
import { ControlPlaneError } from "./schemas";
import { fixedConfigStore, openUseCaseTestDeps } from "./use-cases/testing";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const START = Date.parse("2026-12-23T09:00:00.000Z");

const setup = async (backups: Partial<FactorifyConfig["backups"]>, options: { readonly r2?: false } = {}) => {
  const config = { ...defaultFactorifyConfig, backups: { ...defaultFactorifyConfig.backups, ...backups } };
  const { db, deps: all } = await Effect.runPromise(openUseCaseTestDeps(fixedConfigStore(config)));
  cleanups.push(() => Effect.runPromise(db.close()));
  /** Minutes after the start at which a backup was asked for. */
  const askedAt: Array<number> = [];
  const recordBackup = (at: number, resourceId = "backups/sqlite/factorify-x.db") =>
    db.raw
      .prepare(
        `INSERT INTO audit_log (id, actor, action, resource_type, resource_id, detail_json, created_at)
         VALUES (?, 'system:backup', 'backup.completed', 'backup', ?, '{}', ?)`,
      )
      .run(`aud-${at}-${resourceId}`, resourceId, new Date(at).toISOString());
  const outcome: { fails: boolean } = { fails: false };
  const deps = {
    ...all,
    ...(options.r2 === false ? {} : { r2Config: fakeR2Config }),
    backup: () =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        askedAt.push((now - START) / 60_000);
        if (outcome.fails) return yield* new ControlPlaneError({ code: "external_error", message: "R2 is away" });
        recordBackup(now);
        return { ok: true as const, integrityOk: true as const, r2Key: "backups/sqlite/factorify-x.db", localPath: null, prunedCount: 0 };
      }),
  };
  /** Starts the control plane's backups, lets this long go by, and stops them. */
  const runFor = (...minutes: ReadonlyArray<number>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(START);
        for (const stretch of minutes) {
          const loop = yield* Effect.forkChild(runDatabaseBackups(deps));
          yield* TestClock.adjust(`${stretch} minutes`);
          yield* Fiber.interrupt(loop);
        }
      }).pipe(Effect.provide(TestClock.layer())),
    );
  return { askedAt, outcome, recordBackup, runFor };
};

describe("how often the database is backed up", () => {
  it("backs up soon after the start and then every hour, unless the settings say otherwise", async () => {
    const t = await setup({});
    await t.runFor(125);
    expect(t.askedAt).toEqual([1, 61, 121]);
  });

  it("follows [backups] every_minutes", async () => {
    const t = await setup({ everyMinutes: 15 });
    await t.runFor(50);
    expect(t.askedAt).toEqual([1, 16, 31, 46]);
  });

  it("counts from the last backup and not from the start, so restarts neither put one off nor add one", async () => {
    const t = await setup({ everyMinutes: 1440 });
    t.recordBackup(START - 1430 * 60_000);
    await t.runFor(4, 4, 4, 4);
    expect(t.askedAt).toEqual([10]);
  });

  it("does not count a copy that stayed on this disk, or one dated in the future", async () => {
    const t = await setup({ everyMinutes: 1440 });
    t.recordBackup(START - 60_000, "/data/backups/factorify-1.db");
    t.recordBackup(START + 90 * 86_400_000);
    await t.runFor(30);
    expect(t.askedAt).toEqual([1]);
  });

  it("tries again within the hour after a failure, however rare backups are", async () => {
    const t = await setup({ everyMinutes: 1440 });
    t.outcome.fails = true;
    await t.runFor(125);
    expect(t.askedAt).toEqual([1, 61, 121]);
  });

  it("makes none by itself at 0, or without R2", async () => {
    const off = await setup({ everyMinutes: 0 });
    await off.runFor(300);
    const noR2 = await setup({}, { r2: false });
    await noR2.runFor(300);
    expect([off.askedAt, noR2.askedAt]).toEqual([[], []]);
  });
});

it("uploads a copy that opens, and keeps as many as [backups] says", async () => {
  const r2 = await openFakeR2();
  vi.stubGlobal("fetch", r2.fetch);
  const config = { ...defaultFactorifyConfig, backups: { everyMinutes: 60, keepHourly: 1, keepDaily: 2 } };
  const { db, deps } = await Effect.runPromise(openUseCaseTestDeps(fixedConfigStore(config)));
  cleanups.push(() => Effect.runPromise(db.close()));
  for (const day of ["01", "02", "03"]) r2.store(`backups/sqlite/factorify-2026-01-${day}.db`, Buffer.from("old"), `2026-01-${day}T12:00:00.000Z`);
  r2.store("runs/run-1/film.mp4", Buffer.from("film"), "2026-01-01T12:00:00.000Z");

  const backup = makeBackupRunner({ ...deps, db, r2Config: fakeR2Config });
  const { r2Key, prunedCount } = await Effect.runPromise(backup("operator"));

  expect(prunedCount).toBe(2);
  expect([...r2.objects.keys()].sort()).toEqual(["backups/sqlite/factorify-2026-01-03.db", r2Key, "runs/run-1/film.mp4"].sort());
  const copy = join(tempDir(), "copy.db");
  writeFileSync(copy, r2.objects.get(r2Key ?? "") ?? "");
  const opened = new DatabaseSync(copy, { readOnly: true });
  expect(opened.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  expect(opened.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'factory_runs'").get()).toEqual({ n: 1 });
  opened.close();
});
