import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, expect, it } from "vitest";
import { makeEventBus } from "./adapters";
import { createConfigStore } from "./config-store";
import { runMigrations } from "./db/migrations";
import { createSecretsCipher } from "./db/secrets-crypto";
import { openSqliteDb } from "./db/sqlite";
import { makeControlPlaneDeps } from "./deps";
import type { ControlPlaneDeps } from "./use-case";

/** Every key of ControlPlaneDeps: `satisfies` fails to compile when one is added or removed. */
const everyDep = {
  db: true,
  configStore: true,
  execRepo: true,
  telRepo: true,
  enterpriseRepo: true,
  enrichmentRepo: true,
  instrumentation: true,
  workflow: true,
  queueAndon: true,
  runStages: true,
  runWorkflow: true,
  schedules: true,
  webhooks: true,
  providerCredentials: true,
  runtimeMetrics: true,
  bus: true,
  backup: true,
  artifactsRoot: true,
  r2Config: true,
  benchmarks: true,
  runHierarchy: true,
  agentTranscripts: true,
  providerQuotas: true,
  agentSessions: true,
  runMetrics: true,
  annotationViews: true,
  workflowViews: true,
  workerRegistry: true,
  alerts: true,
  runArtifacts: true,
  runSpans: true,
  serviceAccounts: true,
} satisfies Record<keyof ControlPlaneDeps, true>;

const dirs: Array<string> = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const resources = async () => {
  const dir = mkdtempSync(join(tmpdir(), "factorify-cp-deps-"));
  dirs.push(dir);
  const db = await Effect.runPromise(openSqliteDb(":memory:"));
  await Effect.runPromise(runMigrations(db));
  return {
    db,
    dbPath: ":memory:",
    configStore: await Effect.runPromise(createConfigStore(join(dir, "config.toml"))),
    secretsCipher: await Effect.runPromise(createSecretsCipher(":memory:")),
    bus: makeEventBus(),
    artifactsRoot: join(dir, "artifacts"),
  };
};

it("builds every control-plane dependency from the host's resources", async () => {
  const base = await resources();
  const r2Config = { accountId: "acct", bucket: "bucket", accessKeyId: "id", secretAccessKey: "secret" };
  const deps = makeControlPlaneDeps({ ...base, r2Config });

  expect(Object.keys(deps).sort()).toEqual(Object.keys(everyDep).sort());
  for (const [key, value] of Object.entries(deps)) expect(value, key).toBeDefined();
  expect(deps.db).toBe(base.db);
  expect(deps.configStore).toBe(base.configStore);
  expect(deps.bus).toBe(base.bus);
  expect(deps.artifactsRoot).toBe(base.artifactsRoot);
  expect(deps.r2Config).toBe(r2Config);
  await Effect.runPromise(base.db.close());
});

it("leaves R2 out when it is not configured", async () => {
  const base = await resources();
  const deps = makeControlPlaneDeps(base);

  expect(Object.keys(deps).sort()).toEqual(Object.keys(everyDep).filter((key) => key !== "r2Config").sort());
  await Effect.runPromise(base.db.close());
});
