import { join } from "node:path";
import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { fakeR2Config, tempDir } from "@factorify/testing/testing";
import { makeEventBus } from "./platform/adapters";
import { createConfigStore } from "./platform/config-store";
import { createSecretsCipher } from "./platform/db/secrets-crypto";
import { makeControlPlaneDeps } from "./deps";
import type { ControlPlaneDeps } from "./platform/use-case";
import { openTestDb } from "./platform/testing";

/** Every key of ControlPlaneDeps: `satisfies` fails to compile when one is added or removed. */
const everyDep = {
  db: true,
  configStore: true,
  dispatch: true,
  arms: true,
  factoryDefinitions: true,
  rubrics: true,
  spendLedger: true,
  auditLog: true,
  runList: true,
  runThroughput: true,
  runEnrichments: true,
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
  notifier: true,
  runArtifacts: true,
  runSpans: true,
  runComponents: true,
  serviceAccounts: true,
  outboundWebhooks: true,
  webhookSender: true,
  build: true,
} satisfies Record<keyof ControlPlaneDeps, true>;

const resources = () => Effect.gen(function* () {
  const dir = tempDir();
  const db = yield* openTestDb();
  return {
    db,
    dbPath: ":memory:",
    configStore: yield* createConfigStore(join(dir, "config.toml")),
    secretsCipher: yield* createSecretsCipher(":memory:"),
    bus: makeEventBus(),
    artifactsRoot: join(dir, "artifacts"),
    build: { version: "1.4.0+0a1b2c3", pageBuilt: () => true, verticalProblems: [] },
  };
});

it.effect("builds every control-plane dependency from the host's resources", () => Effect.gen(function* () {
  const base = yield* resources();
  const deps = makeControlPlaneDeps({ ...base, r2Config: fakeR2Config });

  expect(Object.keys(deps).sort()).toEqual(Object.keys(everyDep).sort());
  for (const [key, value] of Object.entries(deps)) expect(value, key).toBeDefined();
  expect(deps.db).toBe(base.db);
  expect(deps.configStore).toBe(base.configStore);
  expect(deps.bus).toBe(base.bus);
  expect(deps.artifactsRoot).toBe(base.artifactsRoot);
  expect(deps.r2Config).toBe(fakeR2Config);
}));

it.effect("leaves R2 out when it is not configured", () => Effect.gen(function* () {
  const base = yield* resources();
  const deps = makeControlPlaneDeps(base);

  expect(Object.keys(deps).sort()).toEqual(Object.keys(everyDep).filter((key) => key !== "r2Config").sort());
}));
