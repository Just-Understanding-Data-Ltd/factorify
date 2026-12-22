/** Helpers for running control-plane use cases straight against an in-memory database in tests. */
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { defaultFactorifyConfig, type FactorifyConfig } from "@tx-agent-kit/config";
import { type EventBus, makeEventBus } from "../adapters";
import type { ConfigStore } from "../config-store";
import { runMigrations } from "../db/migrations";
import { createSecretsCipher } from "../db/secrets-crypto";
import { openSqliteDb, type SqliteDb } from "../db/sqlite";
import { makeControlPlaneDeps } from "../deps";
import type { ControlPlaneError, SseEvent } from "../schemas";
import type { ControlPlaneDeps } from "../use-case";

export interface UseCaseTestDb {
  readonly db: SqliteDb;
  readonly bus: EventBus;
  /** Every event emitted on the bus, in order. */
  readonly events: ReadonlyArray<SseEvent>;
  /** The audit actions recorded against one resource, in order. */
  readonly auditFor: (resourceId: string) => ReadonlyArray<string>;
}

export const openUseCaseTestDb: Effect.Effect<UseCaseTestDb, ControlPlaneError> = Effect.gen(function* () {
  const db = yield* openSqliteDb(":memory:");
  yield* runMigrations(db);
  const bus = makeEventBus();
  const events: Array<SseEvent> = [];
  bus.subscribe((event) => events.push(event));
  const auditFor = (resourceId: string) =>
    db.raw
      .prepare(`SELECT action FROM audit_log WHERE resource_id = ? ORDER BY rowid`)
      .all(resourceId)
      .map((row) => String(row["action"]));
  return { db, bus, events, auditFor };
});

/** The value of a JSON column or body, to compare with. */
export const parseJson = Schema.decodeSync(Schema.fromJsonString(Schema.Json));

/** A config store over fixed settings, for tests that never write config.toml. */
export const fixedConfigStore = (config: FactorifyConfig = defaultFactorifyConfig): ConfigStore => ({
  configPath: ":memory:",
  getConfig: () => config,
  getTomlText: () => "",
  syncQueueToToml: () => Effect.succeed(config),
});

export interface UseCaseTestDeps extends UseCaseTestDb {
  readonly deps: ControlPlaneDeps;
}

/** Every control-plane service, built the way the server builds them, over an in-memory database. */
export const openUseCaseTestDeps = (
  configStore: ConfigStore = fixedConfigStore(),
): Effect.Effect<UseCaseTestDeps, ControlPlaneError> =>
  Effect.gen(function* () {
    const testDb = yield* openUseCaseTestDb;
    const deps = makeControlPlaneDeps({
      db: testDb.db,
      dbPath: ":memory:",
      configStore,
      secretsCipher: yield* createSecretsCipher(":memory:"),
      bus: testDb.bus,
      artifactsRoot: join(tmpdir(), "factorify-use-case-artifacts"),
    });
    return { ...testDb, deps };
  });

/** The error code a use case failed with, or "succeeded". */
export const failureCode = <A>(effect: Effect.Effect<A, ControlPlaneError>): Effect.Effect<string> =>
  effect.pipe(Effect.match({ onFailure: (error) => error.code, onSuccess: () => "succeeded" }));
