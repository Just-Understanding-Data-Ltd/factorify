import type { SQLOutputValue } from "node:sqlite";
import { defaultFactorifyConfig, mergeFactorifyConfig } from "@factorify/config";
import { Effect, Schema } from "effect";
import { describe, expect, it, vi } from "vitest";
import { signWebhookPayload } from "@domains/factories";
import { pinnedWorkflow } from "@domains/factory-runs";
import { runMigrations } from "../db/migrations";
import { openSqliteDb } from "../db/sqlite";
import { checkVerticalPlugin, registerVerticalPlugin } from "../plugins";
import { addStagesFactory, ARTICLE, factory, ok, openWorkflowTest, T0, type WorkflowTest } from "./testing";
import { resolveApproval } from "../use-cases/approvals";
import { addBenchmarkCase, replayBenchmark } from "../use-cases/benchmarks";
import { proposeTopics } from "../use-cases/queues";
import { resumeRun, spawnChildRun } from "../use-cases/runs";
import { createSchedule, triggerSchedule } from "../use-cases/schedules";
import { createWebhook, ingestWebhook } from "../use-cases/webhooks";

const rubricOf = (manifestJson: SQLOutputValue | undefined) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ rubric: Schema.Json })))(manifestJson).rubric;

// @spec INV-DUR-006
it("pins the factory's workflow and rubric on a run however it is created, over anything the caller supplies", () => Effect.runPromise(Effect.gen(function* () {
  const t = yield* openWorkflowTest();
  const forged = { workflow: { name: "forged", version: 9 }, rubric: { passMark: 1, criteriaJson: "[]" } };
  yield* t.push("pushed", "fac", forged);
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
      .map((row) => [`${String(row["id"])}`, { factoryId: row["factory_id"], workflow: pinnedWorkflow(String(row["manifest_json"])), rubric: rubricOf(row["manifest_json"]) }]),
  );
  expect([...pins.keys()]).toEqual(expect.arrayContaining(["pushed", "spawned", ...topics.accepted.map((a) => a.runId), ...scheduled.createdRunIds]));
  for (const [id, pin] of pins) {
    if (pin.factoryId === "fac") expect(pin, id).toMatchObject({ workflow: ARTICLE, rubric: { passMark: 80, criteriaJson: '["clear"]' } });
  }
  expect([...pins.keys()].some((id) => id.startsWith("whrun"))).toBe(true);
  t.close();
})));

describe("a factory that cannot run", () => {
  const cannotRun = ["old", "no-such-factory"];
  const runs = (t: WorkflowTest) => t.db.raw.prepare(`SELECT id FROM factory_runs ORDER BY id`).all().map((row) => row["id"]);
  /** What a refused call said. */
  const refusal = <A, E extends { readonly code: string; readonly message: string }, R>(call: Effect.Effect<A, E, R>) =>
    call.pipe(Effect.match({ onSuccess: () => "queued", onFailure: ({ code, message }) => `${code}: ${message}` }));

  it("has every way of queueing a run refused as a bad request that names it", () => Effect.runPromise(Effect.gen(function* () {
    const t = yield* openWorkflowTest();
    addStagesFactory(t.db, "old");
    yield* t.push("parent");
    for (const factoryId of cannotRun) {
      const refused = [
        refusal(t.push("pushed", factoryId)),
        refusal(proposeTopics.run(t.deps, { queueId: "default", factoryId, topics: [{ title: "Topic", payloadJson: "{}" }] })),
        refusal(spawnChildRun.run(t.deps, { parentRunId: "parent", parentStageId: "a", factoryId, title: "C", payloadJson: "{}" })),
        refusal(createWebhook.run(t.deps, { name: "Hook", factoryId })),
        refusal(
          createSchedule.run(t.deps, { name: "Nightly", factoryId, cronExpr: "0 3 * * *" }).pipe(
            Effect.flatMap(({ schedule }) => triggerSchedule.run(t.deps, { scheduleId: schedule.id })),
          ),
        ),
      ];
      for (const said of yield* Effect.all(refused)) {
        expect(said).toMatch(/^bad_request: /);
        expect(said).toContain(`"${factoryId}"`);
      }
    }
    expect(runs(t)).toEqual(["parent"]);
    t.close();
  })));

  it("has a workflow that waits on a child of it told so", () => Effect.runPromise(Effect.gen(function* () {
    const t = yield* openWorkflowTest();
    addStagesFactory(t.db, "old");
    yield* t.push("parent");
    const run = yield* t.take("parent");
    const asked = yield* run.ask({ kind: "child", name: "part", factoryId: "old", title: "Part", input: {} });
    expect(asked).toMatchObject({ state: "ready", outcome: { ok: false, error: { signature: "child_refused" } } });
    expect(runs(t)).toEqual(["parent"]);
    t.close();
  })));

  it("has a due schedule skipped, which says why, and a delivery refused without being remembered", () => Effect.runPromise(Effect.gen(function* () {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    const t = yield* openWorkflowTest();
    const { schedule } = yield* createSchedule.run(t.deps, { name: "Hourly", factoryId: "fac", cronExpr: "0 * * * *" });
    const { trigger, signingSecretOnce } = yield* createWebhook.run(t.deps, { name: "Hook", factoryId: "fac" });
    t.db.raw.exec(`UPDATE factories SET workflow_name = NULL, workflow_version = NULL WHERE id = 'fac'`);

    const fired = yield* t.deps.schedules.tickDueSchedules(new Date(schedule.next_run_at), 3_600);
    expect(fired).toMatchObject([{ outcome: "skipped", createdRunIds: [] }]);
    const after = yield* t.deps.schedules.getSchedule(schedule.id);
    expect(after?.last_error).toContain('"fac" has no workflow');
    expect(after && after.next_run_at > schedule.next_run_at).toBe(true);

    const deliver = ingestWebhook.run(t.deps, {
      triggerId: trigger.id,
      rawBody: "{}",
      headers: { "x-factorify-signature": signWebhookPayload("{}", signingSecretOnce), "x-delivery-id": "d-1" },
    });
    expect(yield* refusal(deliver)).toContain('"fac" has no workflow');
    expect(runs(t)).toEqual([]);
    // Once the factory can run, the sender's next try is taken.
    yield* registerVerticalPlugin(t.db, { id: "test", name: "Test", version: "2", rubrics: [], arms: [], factories: [factory("fac")] });
    expect(yield* deliver).toMatchObject({ status: "enqueued" });
    t.close();
    vi.useRealTimers();
  })));
});

// @spec INV-DUR-006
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
  t.close();
})));

// @spec INV-DUR-006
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
  const spec = factory("fac");
  const circular: { self?: object } = {};
  circular.self = circular;
  const poster = () => "run";
  poster.version = 3;
  poster.input = circular;
  for (const workflow of [{ name: "poster", version: 3, input: circular, run: () => "run" }, poster]) {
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
  factory_runs: ["required_capabilities", "arm_reward"],
  factories: ["workflow_name", "workflow_version", "agents_json"],
  workers: ["workflows_json", "load_json"],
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
    "agents_json",
    "child_run_id",
    "wait_json",
    "awaited",
  ],
} as const;

it("adds the workflow columns to a database from before them", () => Effect.runPromise(Effect.gen(function* () {
  const db = yield* openSqliteDb(":memory:");
  yield* runMigrations(db);
  for (const [table, columns] of Object.entries(NEW_COLUMNS)) for (const column of columns) db.raw.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  yield* runMigrations(db);
  for (const [table, columns] of Object.entries(NEW_COLUMNS)) {
    const now = Schema.decodeUnknownSync(Columns)(db.raw.prepare(`SELECT name FROM pragma_table_info('${table}')`).all()).map((c) => c.name);
    expect(now, table).toEqual(expect.arrayContaining([...columns]));
  }
  db.raw.close();
})));
