import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { defaultFactorifyConfig, mergeFactorifyConfig } from "@tx-agent-kit/config";
import { Effect, Schema } from "effect";
import { expect, it } from "vitest";
import { signWebhookPayload } from "@tx-agent-kit/factories";
import { pinnedWorkflow } from "@tx-agent-kit/factory-runs";
import { runMigrations } from "../db/migrations";
import { openSqliteDb } from "../db/sqlite";
import { checkVerticalPlugin, registerVerticalPlugin } from "../plugins";
import { ARTICLE, factory, ok, openWorkflowTest } from "./testing";
import { resolveApproval } from "../use-cases/approvals";
import { addBenchmarkCase, replayBenchmark } from "../use-cases/benchmarks";
import { proposeTopics } from "../use-cases/queues";
import { resumeRun, spawnChildRun } from "../use-cases/runs";
import { createSchedule, triggerSchedule } from "../use-cases/schedules";
import { createWebhook, ingestWebhook } from "../use-cases/webhooks";

// @spec INV-WF-023
it("pins the factory's workflow on a run however it is created, over anything the caller supplies", () => Effect.runPromise(Effect.gen(function* () {
  const t = yield* openWorkflowTest();
  const forged = { workflow: { name: "forged", version: 9 } };
  yield* t.push("pushed", "fac", forged);
  yield* t.push("staged", "stages", forged);
  yield* t.push("unknown", "no-such-factory", forged);
  yield* spawnChildRun.run(t.deps, { parentRunId: "pushed", parentStageId: "a", factoryId: "fac", runId: "spawned", title: "C", payloadJson: JSON.stringify(forged) });
  const topics = yield* proposeTopics.run(t.deps, { queueId: "default", factoryId: "fac", topics: [{ title: "Topic", payloadJson: JSON.stringify(forged) }] });
  const { schedule } = yield* createSchedule.run(t.deps, { name: "Nightly", factoryId: "fac", cronExpr: "0 3 * * *" });
  const scheduled = yield* triggerSchedule.run(t.deps, { scheduleId: schedule.id });
  const { trigger, signingSecretOnce } = yield* createWebhook.run(t.deps, { name: "Hook", factoryId: "fac" });
  const rawBody = JSON.stringify({ title: "Hook", ...forged });
  yield* ingestWebhook.run(t.deps, {
      triggerId: trigger.id,
      rawBody,
      headers: { "x-factorify-signature": signWebhookPayload(rawBody, signingSecretOnce), "x-delivery-id": "d-1" },
    });
  const { suite } = yield* addBenchmarkCase.run(t.deps, { suiteId: "auto", runId: "pushed" });
  yield* replayBenchmark.run(t.deps, { suiteId: suite.id });

  const pins = new Map(
    t.db.raw
      .prepare(`SELECT id, factory_id, manifest_json FROM factory_runs`)
      .all()
      .map((row) => [`${String(row["id"])}`, { factoryId: row["factory_id"], workflow: pinnedWorkflow(String(row["manifest_json"])) }]),
  );
  for (const id of ["pushed", "spawned", ...topics.accepted.map((a) => a.runId), ...scheduled.createdRunIds]) {
    expect(pins.get(id)?.workflow, id).toEqual(ARTICLE);
  }
  expect([...pins.values()].filter((pin) => pin.factoryId === "fac" && pin.workflow?.name !== "article")).toEqual([]);
  expect([...pins.keys()].some((id) => id.startsWith("whrun"))).toBe(true);
  expect(pins.get("staged")?.workflow).toBeUndefined();
  expect(pins.get("unknown")?.workflow).toBeUndefined();
  t.close();
})));

// @spec INV-WF-023
it("keeps a run on the version it was created with when its factory moves on, through a resume too", () => Effect.runPromise(Effect.gen(function* () {
  const t = yield* openWorkflowTest();
  yield* t.push("r1");
  const { factories, ...plugin } = { id: "test", name: "Test", version: "2", rubrics: [], arms: [], factories: [factory("fac", { workflow: { name: "article", version: 2 } })] };
  yield* registerVerticalPlugin(t.db, { ...plugin, factories });
  yield* t.push("r2");
  expect(yield* (yield* t.take("r1")).finish(ok())).toBe("passed");
  expect(yield* t.claim()).toBeNull();
  yield* t.register("w2", { workflows: ["article@2"] });
  expect((yield* t.claim("w2"))?.id).toBe("r2");
  yield* resumeRun.run(t.deps, { runId: "r1" });
  expect(yield* t.claim("w2")).toBeNull();
  expect((yield* t.claim("w1"))?.id).toBe("r1");
  // A factory that goes back to stages stops naming a workflow.
  yield* registerVerticalPlugin(t.db, { ...plugin, factories: [factory("fac", { workflow: undefined, stagesJson: "[]" })] });
  yield* t.push("r3");
  expect(pinnedWorkflow(t.runRow("r3").manifest_json)).toBeUndefined();
  t.close();
})));

// @spec INV-WF-023
it("keeps the version through a retry and a rewind", () => Effect.runPromise(Effect.gen(function* () {
  const t = yield* openWorkflowTest(mergeFactorifyConfig({ retry: { ...defaultFactorifyConfig.retry, initialIntervalSec: 0 } }));
  yield* t.push("r1");
  yield* registerVerticalPlugin(t.db, { id: "test", name: "Test", version: "2", rubrics: [], arms: [], factories: [factory("fac", { workflow: { name: "article", version: 2 } })] });
  yield* t.register("w2", { workflows: ["article@2"] });
  const first = yield* t.take("r1");
  yield* first.step("write");
  yield* first.startStep("check");
  yield* first.retry("check", { signature: "down", message: "down" });
  expect(yield* t.claim("w2")).toBeNull();
  const second = yield* t.take("r1");
  yield* second.ask({ kind: "review", name: "ok" });
  yield* second.waitFor("ok");
  yield* resolveApproval.run(t.deps, { approvalId: yield* t.gate("r1", "ok"), decision: "rewind", reviewer: "alice", rewindToStage: "write" });
  expect(yield* t.claim("w2")).toBeNull();
  expect((yield* (yield* t.take("r1")).open()).workflow).toEqual(ARTICLE);
  t.close();
})));

it("takes only the name and version of the workflow a vertical exports, which is code", () => {
  const { stagesJson: _none, ...spec } = factory("fac");
  const circular: { self?: object } = {};
  circular.self = circular;
  const exported = Object.assign(() => "run", { version: 3, input: circular });
  Object.defineProperty(exported, "name", { value: "poster" });
  for (const workflow of [{ name: "poster", version: 3, input: circular, run: () => "run" }, exported]) {
    const { plugin, warnings } = checkVerticalPlugin("test", { id: "v", name: "V", version: "1", rubrics: [], arms: [], factories: [{ ...spec, workflow }] });
    expect(warnings).toEqual([]);
    expect(plugin?.factories[0]?.workflow).toEqual({ name: "poster", version: 3 });
  }
  const { plugin, warnings } = checkVerticalPlugin("test", { id: "v", name: "V", version: "1", rubrics: [], arms: [], factories: [{ ...spec, workflow: { name: "poster", version: 0 } }] });
  expect(plugin?.factories).toEqual([]);
  expect(warnings).toHaveLength(1);
});

const Columns = Schema.Array(Schema.Struct({ name: Schema.String }));
const NEW_COLUMNS = {
  factory_runs: ["required_capabilities"],
  factories: ["workflow_name", "workflow_version"],
  workers: ["workflows_json"],
  workflow_journal: [
    "kind",
    "started_seq",
    "finished_seq",
    "started_at",
    "finished_at",
    "attempt",
    "worker_id",
    "duration_ms",
    "cost_millicents",
    "score",
    "blockers",
    "artifact_json",
    "child_run_id",
    "wait_json",
    "awaited",
  ],
} as const;

it("adds the workflow columns to a database that has runs, and leaves those runs as they were", () => Effect.runPromise(Effect.gen(function* () {
  const dir = mkdtempSync(join(tmpdir(), "factorify-upgrade-"));
  const path = join(dir, "control-plane.db");
  const first = yield* openSqliteDb(path);
  yield* runMigrations(first);
  first.raw.close();
  // The database as it was before typed workflows, with a run part of the way through its stages.
  const old = new DatabaseSync(path);
  for (const [table, columns] of Object.entries(NEW_COLUMNS)) for (const column of columns) old.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  old.exec(
    `INSERT INTO factories (id, name, version, output_type, stages_json, default_rubric_id, updated_at) VALUES ('stages', 'S', '1', 'text/markdown', '[{"id":"write"}]', 'rb', 'then');
     INSERT INTO factory_runs (id, factory_id, queue_id, title, status, current_stage, input_sha256, manifest_json, created_at, updated_at)
     VALUES ('old', 'stages', 'default', 'Old', 'queued', 'write', 'sha', '{"stageIds":["write"]}', '2026-01-01', '2026-01-01');
     INSERT INTO workflow_journal (id, run_id, activity_name, idempotency_key, status, result_json, created_at, updated_at)
     VALUES ('j1', 'old', 'write', 'old:write', 'completed', '1', '2026-01-01', '2026-01-01');`,
  );
  old.close();

  const t = yield* openWorkflowTest(undefined, path);
  for (const [table, columns] of Object.entries(NEW_COLUMNS)) {
    const now = Schema.decodeUnknownSync(Columns)(t.db.raw.prepare(`SELECT name FROM pragma_table_info('${table}')`).all()).map((c) => c.name);
    expect(now, table).toEqual(expect.arrayContaining([...columns]));
  }
  expect(yield* t.entries("old")).toEqual([]);
  expect((yield* t.claim())?.id).toBe("old");
  // Running the migrations again changes nothing.
  yield* runMigrations(t.db);
  expect(t.runRow("old").status).toBe("running");
  t.close();
  rmSync(dir, { recursive: true, force: true });
})));
