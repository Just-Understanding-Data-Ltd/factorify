import { join } from "node:path";
import { Effect } from "effect";
import { expect, it } from "vitest";
import { tempDir } from "@factorify/testing/testing";
import { makeEventBus } from "./adapters";
import { createConfigStore } from "./config-store";
import { createSecretsCipher } from "./db/secrets-crypto";
import { makeControlPlaneDeps } from "./deps";
import type { ControlPlaneDeps } from "./use-case";
import { openTestDb } from "./use-cases/testing";

/** Every key of ControlPlaneDeps: `satisfies` fails to compile when one is added or removed. */
const everyDep = {
  db: true,
  configStore: true,
  execRepo: true,
  arms: true,
  factoryDefinitions: true,
  rubrics: true,
  spendLedger: true,
  auditLog: true,
  runList: true,
  enrichmentRepo: true,
  instrumentation: true,
  workflow: true,
  queueAndon: true,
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
  agentSessions: true,
  runMetrics: true,
  annotations: true,
  reviewSettings: true,
  runReviews: true,
  runComparisons: true,
  workflowViews: true,
  workerRegistry: true,
  alerts: true,
  runArtifacts: true,
  runSpans: true,
  serviceAccounts: true,
  build: true,
} satisfies Record<keyof ControlPlaneDeps, true>;

const resources = async () => {
  const dir = tempDir();
  const db = await Effect.runPromise(openTestDb());
  return {
    db,
    dbPath: ":memory:",
    configStore: await Effect.runPromise(createConfigStore(join(dir, "config.toml"))),
    secretsCipher: await Effect.runPromise(createSecretsCipher(":memory:")),
    bus: makeEventBus(),
    artifactsRoot: join(dir, "artifacts"),
    build: { version: "1.4.0+0a1b2c3", pageBuilt: () => true },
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
