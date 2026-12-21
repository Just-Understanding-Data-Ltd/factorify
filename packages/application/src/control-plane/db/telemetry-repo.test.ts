import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { runMigrations } from "./migrations";
import { openSqliteDb, type SqliteDb } from "./sqlite";
import { makeTelemetryRepo } from "./telemetry-repo";

const dbs: Array<{ readonly db: SqliteDb; readonly dir: string }> = [];
afterEach(() => {
  for (const { db, dir } of dbs.splice(0)) {
    db.raw.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const openDb = async (): Promise<SqliteDb> => {
  const dir = mkdtempSync(join(tmpdir(), "factorify-telemetry-"));
  const db = await Effect.runPromise(openSqliteDb(join(dir, "cp.sqlite")));
  await Effect.runPromise(runMigrations(db));
  dbs.push({ db, dir });
  return db;
};

const insertArm = (db: SqliteDb, id: string, trials: number, successes: number) =>
  db.raw
    .prepare(
      `INSERT INTO bandit_arms (id, factory_id, slug, status, config_json, trials, successes, reward_sum, updated_at)
       VALUES (?, 'f1', ?, 'active', '{}', ?, ?, ?, '2026-01-01T00:00:00.000Z')`,
    )
    .run(id, id, trials, successes, successes);

const ArmCounts = Schema.Struct({ trials: Schema.Number, successes: Schema.Number, reward_sum: Schema.Number });

const armTrials = (db: SqliteDb, id: string) =>
  Schema.decodeUnknownSync(ArmCounts)(
    db.raw.prepare(`SELECT trials, successes, reward_sum FROM bandit_arms WHERE id = ?`).get(id),
  );

describe("applyBanditDriftDecay", () => {
  // Rounding trials * 0.95 back to the same integer meant an arm with 10 or fewer trials never
  // decayed, so a young arm's early luck was never forgotten.
  it("shrinks every arm with trials when the factor is below 1", async () => {
    const db = await openDb();
    insertArm(db, "small", 10, 6);
    insertArm(db, "tiny", 1, 1);
    insertArm(db, "big", 200, 100);
    await Effect.runPromise(makeTelemetryRepo(db).applyBanditDriftDecay({ factoryId: "f1", decayFactor: 0.95 }));
    expect(armTrials(db, "small").trials).toBeLessThan(10);
    expect(armTrials(db, "tiny").trials).toBe(0);
    expect(armTrials(db, "big").trials).toBe(190);
    for (const id of ["small", "tiny", "big"]) {
      const arm = armTrials(db, id);
      expect(arm.successes).toBeLessThanOrEqual(arm.trials);
      expect(arm.reward_sum).toBeLessThanOrEqual(arm.trials);
    }
  });

  it("leaves arms alone when the factor is 1", async () => {
    const db = await openDb();
    insertArm(db, "small", 10, 6);
    await Effect.runPromise(makeTelemetryRepo(db).applyBanditDriftDecay({ factoryId: "f1", decayFactor: 1 }));
    expect(armTrials(db, "small")).toEqual({ trials: 10, successes: 6, reward_sum: 6 });
  });
});
