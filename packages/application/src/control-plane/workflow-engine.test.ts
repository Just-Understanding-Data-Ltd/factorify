import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { signWebhookPayload } from "@tx-agent-kit/factories";
import { proposeTopics } from "./use-cases/queues";
import { resumeRun, spawnChildRun } from "./use-cases/runs";
import { createSchedule, triggerSchedule } from "./use-cases/schedules";
import { failureCode, openUseCaseTestDeps } from "./use-cases/testing";
import { createWebhook, ingestWebhook } from "./use-cases/webhooks";
import type { SqliteDb } from "./db/sqlite";

const STAGES = '[{"id":"script"},{"id":"draft"},{"id":"render"},{"id":"publish"}]';

// The use cases run straight against an in-memory database with the production DDL.
const setup = async () => {
  const testDb = await Effect.runPromise(openUseCaseTestDeps());
  testDb.db.raw
    .prepare(
      `INSERT INTO factories (id, name, version, output_type, stages_json, default_rubric_id, updated_at)
       VALUES ('fac', 'Factory', '1.0.0', 'video', ?, 'rb', 'then')`,
    )
    .run(STAGES);
  await Effect.runPromise(
    testDb.deps.queueAndon.pushBatch("default", {
      factoryId: "fac",
      items: [{ runId: "run_a", title: "A", payloadJson: "{}" }],
    }),
  );
  return testDb;
};

/** Journal one completed result per stage of a run, keyed `<run>:<stage>`. */
const journal = (deps: Awaited<ReturnType<typeof setup>>["deps"], runId: string, stages: ReadonlyArray<string>) =>
  Effect.runPromise(
    Effect.forEach(stages, (stage) =>
      deps.workflow.runDurableActivity({
        runId,
        activityName: stage,
        idempotencyKey: `${runId}:${stage}`,
        result: Schema.Number,
        execute: Effect.succeed(1),
      }),
    ),
  );

const setRun = (db: SqliteDb, runId: string, status: string, stage: string) =>
  db.raw.prepare(`UPDATE factory_runs SET status = ?, current_stage = ? WHERE id = ?`).run(status, stage, runId);

const TABLES = [
  "factory_runs",
  "workflow_journal",
  "factory_events",
  "agent_sessions",
  "agent_messages",
  "run_activities",
  "approval_gates",
  "workflow_signals",
  "queues",
] as const;

/** Every row a resume could touch, to prove a refused resume wrote nothing. */
const snapshot = (db: SqliteDb) =>
  TABLES.map((table) => ({ table, rows: db.raw.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all() }));

const journalKeys = (db: SqliteDb, runId: string) =>
  db.raw
    .prepare(
      `SELECT idempotency_key FROM workflow_journal
       WHERE run_id = ? AND status NOT IN ('invalidated', 'retired') ORDER BY idempotency_key`,
    )
    .all(runId)
    .map((row) => String(row["idempotency_key"]));

const ResetEvent = Schema.Struct({
  event_type: Schema.String,
  actor: Schema.String,
  stage_id: Schema.NullOr(Schema.String),
  payload_json: Schema.fromJsonString(
    Schema.Struct({
      fromStatus: Schema.String,
      toStatus: Schema.String,
      kind: Schema.String,
      attempt: Schema.Number,
      fromStage: Schema.String,
      toStage: Schema.String,
      mode: Schema.String,
      actor: Schema.String,
      invalidatedJournalKeys: Schema.fromJsonString(Schema.Array(Schema.String)),
    }),
  ),
});
const runLifecycleEvents = (db: SqliteDb, runId: string) =>
  db.raw
    .prepare(
      `SELECT event_type FROM factory_events WHERE run_id = ? AND event_type IN ('run_reset', 'run_resumed') ORDER BY rowid`,
    )
    .all(runId)
    .map((row) => String(row["event_type"]));
const resetEvents = (db: SqliteDb, runId: string) =>
  Schema.decodeUnknownSync(Schema.Array(ResetEvent))(
    db.raw
      .prepare(
        `SELECT event_type, actor, stage_id, payload_json FROM factory_events WHERE run_id = ? AND event_type = 'run_reset' ORDER BY rowid`,
      )
      .all(runId),
  );

const runState = (db: SqliteDb, runId: string) =>
  Schema.decodeUnknownSync(
    Schema.Struct({ status: Schema.String, current_stage: Schema.String, priority: Schema.String, manifest_json: Schema.String }),
  )(db.raw.prepare(`SELECT status, current_stage, priority, manifest_json FROM factory_runs WHERE id = ?`).get(runId));

describe("resume from a stage", () => {
  // @spec INV-DISPATCH-027
  it("leaves a paused queue paused and the run in it, also when another queue is active", async () => {
    const { db, deps } = await setup();
    await Effect.runPromise(
      deps.queueAndon.pushBatch("other", { factoryId: "fac", items: [{ runId: "run_b", title: "B", payloadJson: "{}" }] }),
    );
    setRun(db, "run_a", "failed", "draft");
    for (const status of ["paused", "draining"]) {
      db.raw.prepare(`UPDATE queues SET status = ?, consecutive_failures = 3 WHERE id = 'default'`).run(status);

      const out = await Effect.runPromise(resumeRun.run(deps, { runId: "run_a", fromStage: "draft" }));

      expect(out).toMatchObject({ ok: true, status: "queued" });
      expect(db.raw.prepare(`SELECT queue_id, status FROM factory_runs WHERE id = 'run_a'`).get()).toEqual({
        queue_id: "default",
        status: "queued",
      });
      expect(db.raw.prepare(`SELECT status, consecutive_failures FROM queues WHERE id = 'default'`).get()).toEqual({
        status,
        consecutive_failures: 3,
      });
    }
    db.raw.close();
  });

  // @spec INV-DUR-005
  it("refuses a stage outside the run's pinned list with bad_request and writes nothing", async () => {
    const { db, deps } = await setup();
    await journal(deps, "run_a", ["script", "draft"]);
    setRun(db, "run_a", "failed", "draft");
    const before = snapshot(db);
    const refused = await Effect.runPromise(
      failureCode(resumeRun.run(deps, { runId: "run_a", fromStage: "nope", prompt: "try again", mode: "fork" })),
    );
    expect(refused).toBe("bad_request");
    expect(snapshot(db)).toEqual(before);
    db.raw.close();
  });

  // @spec INV-DUR-005
  it("records run_reset with the previous status and stage, target, mode, actor and forgotten journal keys, and no run_resumed", async () => {
    const { db, deps, events } = await setup();
    await journal(deps, "run_a", ["script", "draft", "render", "publish"]);
    setRun(db, "run_a", "passed", "publish");

    const out = await Effect.runPromise(resumeRun.run(deps, { runId: "run_a", fromStage: "draft" }));
    expect(out).toMatchObject({ ok: true, status: "queued", fromStage: "draft" });
    expect(out).not.toHaveProperty("resetEvent");
    expect(runState(db, "run_a")).toMatchObject({ status: "queued", current_stage: "draft", priority: "high" });
    expect(journalKeys(db, "run_a")).toEqual(["run_a:script"]);
    const [reset, ...others] = resetEvents(db, "run_a");
    expect(others).toEqual([]);
    expect(reset).toEqual({
      event_type: "run_reset",
      actor: "operator",
      stage_id: "draft",
      payload_json: {
        fromStatus: "passed",
        toStatus: "queued",
        kind: "reset",
        attempt: 0,
        fromStage: "publish",
        toStage: "draft",
        mode: "resume",
        actor: "operator",
        invalidatedJournalKeys: ["run_a:draft", "run_a:render", "run_a:publish"],
      },
    });
    expect(runLifecycleEvents(db, "run_a")).toEqual(["run_reset"]);
    // The committed event is announced to live subscribers too.
    expect(events.filter((event) => event.type === "run_reset")).toHaveLength(1);
    db.raw.close();
  });

  // @spec INV-DUR-005
  it("records run_reset but forgets nothing when downstream invalidation is off", async () => {
    const { db, deps } = await setup();
    await journal(deps, "run_a", ["render", "publish"]);
    setRun(db, "run_a", "passed", "publish");
    await Effect.runPromise(resumeRun.run(deps, { runId: "run_a", fromStage: "render", invalidateDownstream: false }));
    expect(journalKeys(db, "run_a")).toEqual(["run_a:publish", "run_a:render"]);
    expect(resetEvents(db, "run_a").map((event) => event.payload_json.invalidatedJournalKeys)).toEqual([[]]);
    db.raw.close();
  });

  // @spec INV-DUR-005
  it("rolls the reset, its event and the forgotten journal back together when the resume transaction fails", async () => {
    const { db, deps } = await setup();
    await journal(deps, "run_a", ["render"]);
    setRun(db, "run_a", "failed", "render");
    db.raw.exec(
      `CREATE TRIGGER refuse_activities BEFORE INSERT ON run_activities BEGIN SELECT RAISE(ABORT, 'activities down'); END`,
    );
    const before = snapshot(db);
    expect(await Effect.runPromise(failureCode(resumeRun.run(deps, { runId: "run_a", fromStage: "render" })))).toBe("db_error");
    expect(snapshot(db)).toEqual(before);
    db.raw.close();
  });

  // @spec INV-DUR-005
  it("refuses to reset a running run with conflict and writes nothing", async () => {
    const { db, deps } = await setup();
    setRun(db, "run_a", "running", "draft");
    const before = snapshot(db);
    expect(await Effect.runPromise(failureCode(resumeRun.run(deps, { runId: "run_a", fromStage: "draft" })))).toBe("conflict");
    expect(snapshot(db)).toEqual(before);
    db.raw.close();
  });
});

const Pin = Schema.fromJsonString(
  Schema.Struct({ factoryVersion: Schema.String, stagesSha256: Schema.String, stageIds: Schema.Array(Schema.String) }),
);

describe("run creation pins the factory definition", () => {
  // @spec INV-DUR-006
  it("pins every created run (push, child, topics, schedule, webhook), and resume keeps to the pinned list after the factory changes", async () => {
    const { db, deps } = await setup();
    await Effect.runPromise(
      spawnChildRun.run(deps, {
        parentRunId: "run_a",
        parentStageId: "draft",
        factoryId: "fac",
        runId: "run_child",
        title: "Child",
        payloadJson: "{}",
      }),
    );
    const topics = await Effect.runPromise(
      proposeTopics.run(deps, { queueId: "default", factoryId: "fac", topics: [{ title: "Topic", payloadJson: "{}" }] }),
    );
    const { schedule } = await Effect.runPromise(
      createSchedule.run(deps, { name: "Nightly", factoryId: "fac", cronExpr: "0 3 * * *" }),
    );
    const triggered = await Effect.runPromise(triggerSchedule.run(deps, { scheduleId: schedule.id }));
    const { trigger, signingSecretOnce } = await Effect.runPromise(
      createWebhook.run(deps, { name: "Hook", factoryId: "fac" }),
    );
    const rawBody = JSON.stringify({ title: "From the CMS" });
    await Effect.runPromise(
      ingestWebhook.run(deps, {
        triggerId: trigger.id,
        rawBody,
        headers: { "x-factorify-signature": signWebhookPayload(rawBody, signingSecretOnce), "x-delivery-id": "d-1" },
      }),
    );
    const webhookRunIds = db.raw
      .prepare(`SELECT id FROM factory_runs WHERE id LIKE 'whrun%'`)
      .all()
      .map((row) => String(row["id"]));

    const created = [
      "run_a",
      "run_child",
      ...topics.accepted.map((accepted) => accepted.runId),
      ...triggered.createdRunIds,
      ...webhookRunIds,
    ];
    expect(created).toHaveLength(5);
    for (const runId of created) {
      expect(Schema.decodeUnknownSync(Pin)(runState(db, runId).manifest_json), runId).toMatchObject({
        factoryVersion: "1.0.0",
        stageIds: ["script", "draft", "render", "publish"],
      });
    }

    db.raw
      .prepare(`UPDATE factories SET version = '2.0.0', stages_json = ? WHERE id = 'fac'`)
      .run('[{"id":"intro"},{"id":"publish"}]');
    for (const runId of created) {
      setRun(db, runId, "failed", "publish");
      expect(await Effect.runPromise(failureCode(resumeRun.run(deps, { runId, fromStage: "intro" }))), runId).toBe("bad_request");
      expect(await Effect.runPromise(failureCode(resumeRun.run(deps, { runId, fromStage: "render" }))), runId).toBe("succeeded");
    }
    db.raw.close();
  });
});
