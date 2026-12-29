/** Helpers for running control-plane use cases straight against an in-memory database in tests. */
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import type { R2S3Config } from "@domains/factory-runs";
import { ensureIntakeQueue } from "@domains/queues";
import { defaultFactorifyConfig, type FactorifyConfig } from "@factorify/config";
import { attempt } from "@factorify/runtime";
import { closeWithTest } from "@factorify/testing/testing";
import { makeEventBus } from "./adapters";
import type { ConfigStore } from "./config-store";
import { runMigrations } from "./db/migrations";
import { createSecretsCipher } from "./db/secrets-crypto";
import { openSqliteDb, type SqliteDb } from "./db/sqlite";
import { makeControlPlaneDeps } from "../deps";
import { type NameLookup, noNameLookup } from "./webhook-sender";
import type { SseEvent } from "./schemas";
import type { ControlPlaneBuild, ControlPlaneDeps } from "./use-case";
import { controlPlaneUseCases } from "../use-cases";

export { failureCode } from "@domains/factory-runs/testing";

/** A database with the control plane's tables, in memory unless it is given a path. It closes with the test. */
export const openTestDb = (dbPath = ":memory:") =>
  openSqliteDb(dbPath).pipe(
    Effect.tap(({ raw }) => Effect.sync(() => closeWithTest(raw))),
    Effect.tap(runMigrations),
  );

/** Every row of every table, by which a test sees what was written, or that nothing was. */
export const everyRow = ({ raw }: SqliteDb) =>
  Object.fromEntries(
    raw
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
      .all()
      .map(({ name }) => [String(name), raw.prepare(`SELECT * FROM "${String(name)}" ORDER BY rowid`).all()] as const),
  );

export const openUseCaseTestDb = Effect.fnUntraced(function* (dbPath?: string) {
  const db = yield* openTestDb(dbPath);
  const bus = makeEventBus();
  const emitted: Array<SseEvent> = [];
  bus.subscribe((event) => emitted.push(event));
  /** Every event emitted on the bus, in order. */
  const events: ReadonlyArray<SseEvent> = emitted;
  /** The audit actions recorded against one resource, in order. */
  const auditFor = (resourceId: string): ReadonlyArray<string> =>
    db.raw
      .prepare(`SELECT action FROM audit_log WHERE resource_id = ? ORDER BY rowid`)
      .all(resourceId)
      .map((row) => String(row["action"]));
  return { db, bus, events, auditFor };
});

/** Make a queue that runs up to `maxConcurrency` runs at once, unless it is there. */
export const addQueue = ({ db }: { readonly db: SqliteDb }, id: string, maxConcurrency: number) =>
  attempt("run", () => ensureIntakeQueue(db.orm, { id, maxConcurrency, updatedAt: new Date().toISOString() }));

/** A config store over fixed settings, for tests that never write config.toml. */
export const fixedConfigStore = (config: FactorifyConfig = defaultFactorifyConfig): ConfigStore => ({
  configPath: ":memory:",
  getConfig: () => config,
  getReading: () => ({ config, warnings: [], queueSettings: [], providerBlocks: [] }),
  isOutdated: () => false,
  syncQueueToToml: () => Effect.void,
  addProviderToToml: () => Effect.void,
  removeProviderFromToml: () => Effect.void,
  setProviderReserve: () => Effect.void,
  setProviderPacing: () => Effect.void,
});

/** Every control-plane service, built the way the server builds them, over a database in memory unless it is given a file. */
export const openUseCaseTestDeps = Effect.fnUntraced(function* (
  configStore: ConfigStore = fixedConfigStore(),
  {
    dbPath = ":memory:",
    artifactsRoot = join(tmpdir(), "factorify-use-case-artifacts"),
    build = { version: "1.4.0+0a1b2c3", pageBuilt: () => true, verticalProblems: [] },
    r2Config,
    webhookPrivateAddresses = false,
    webhookNameLookup = noNameLookup,
  }: {
    readonly dbPath?: string;
    readonly artifactsRoot?: string;
    readonly build?: ControlPlaneBuild;
    readonly r2Config?: R2S3Config;
    readonly webhookPrivateAddresses?: boolean;
    /** Where the names of receivers lead. By default nowhere, so that no test asks a name server. */
    readonly webhookNameLookup?: NameLookup;
  } = {},
) {
  const testDb = yield* openUseCaseTestDb(dbPath);
  const deps = makeControlPlaneDeps({
    db: testDb.db,
    dbPath,
    configStore,
    secretsCipher: yield* createSecretsCipher(":memory:"),
    bus: testDb.bus,
    artifactsRoot,
    build,
    webhookPrivateAddresses,
    webhookNameLookup,
    ...(r2Config ? { r2Config } : {}),
    ...(dbPath === ":memory:" ? {} : { localBackupsDir: join(dirname(dbPath), "backups") }),
  });
  // The server does this when it starts.
  yield* deps.providerCredentials.ensureDefaults();
  return { ...testDb, deps };
});

export type UseCaseTestDeps = Effect.Success<ReturnType<typeof openUseCaseTestDeps>>;

/** Run a use case by id through its full pipeline (input decoding, handler), as every adapter does. */
export const execute = (deps: ControlPlaneDeps, id: string, raw: object) => {
  const useCase = controlPlaneUseCases.find((candidate) => candidate.id === id);
  return useCase ? useCase.execute(deps, raw) : Effect.die(`No use case ${id}`);
};
