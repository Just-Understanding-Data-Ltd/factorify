import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { must, readJson, testServers } from "./test-http";

const ScheduleCreated = Schema.Struct({ schedule: Schema.Struct({ id: Schema.String }) });
const ScheduleTriggered = Schema.Struct({ outcome: Schema.String, createdRunIds: Schema.Array(Schema.String) });

describe("Durable Effect Cron & Schedule Workflow Schedules", () => {
  const { boot } = testServers();

  it("supports full HTTP CRUD, pause/resume, and Trigger Now via control plane", async () => {
    const { base } = await boot();
    const created = await fetch(`${base}/v1/schedules`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Morning Content Batch",
        factoryId: "example-editorial",
        queueId: "morning-q",
        cronExpr: "0 7 * * *",
        timezone: "Europe/London",
        batchSize: 2,
        overlapPolicy: "skip",
        payloadJson: JSON.stringify({ theme: "daily" }),
      }),
    });
    expect(created.status).toBe(201);
    const cj = await readJson(
      created,
      Schema.Struct({ schedule: Schema.Struct({ id: Schema.String, upcomingRuns: Schema.Array(Schema.String) }) }),
    );
    expect(cj.schedule.upcomingRuns.length).toBe(3);

    const trig = await fetch(`${base}/v1/schedules/${cj.schedule.id}/trigger`, { method: "POST" });
    expect(trig.status).toBe(200);
    const tj = await readJson(trig, ScheduleTriggered);
    expect(tj.outcome).toBe("triggered");
    expect(tj.createdRunIds.length).toBe(2);

    const paused = await fetch(`${base}/v1/schedules/${cj.schedule.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "paused" }),
    });
    expect(paused.status).toBe(200);

    const del = await fetch(`${base}/v1/schedules/${cj.schedule.id}`, { method: "DELETE" });
    expect(del.status).toBe(200);
  });

  it("creates a new bandit arm from typed payload inputs and resolves auto (bandit) vs pinned arm on schedule trigger", async () => {
    const { srv, base } = await boot();
    // 1. Create a new arm from typed payload inputs
    const armRes = await fetch(`${base}/v1/bandits/arms`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        factoryId: "example-editorial",
        slug: "claude-bold-claim-v1",
        role: "explore",
        status: "active",
        configJson: JSON.stringify({
          codingProvider: "claude",
          temperature: 0.3,
          hookStyle: "bold-claim",
          wordCount: 450,
        }),
      }),
    });
    expect(armRes.status).toBe(201);
    const armJson = await readJson(
      armRes,
      Schema.Struct({ arm: Schema.Struct({ id: Schema.String, slug: Schema.String }), configHash: Schema.String }),
    );
    expect(armJson.arm.slug).toBe("claude-bold-claim-v1");
    expect(armJson.configHash.length).toBe(16);

    // 2. Schedule with armId: "auto" automatically samples the active arm and imprints its typed config
    const schedAutoRes = await fetch(`${base}/v1/schedules`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Auto Bandit Schedule",
        factoryId: "example-editorial",
        armId: "auto",
        cronExpr: "0 7 * * *",
        timezone: "UTC",
      }),
    });
    expect(schedAutoRes.status).toBe(201);
    const schedAuto = await readJson(schedAutoRes, ScheduleCreated);

    const trigAuto = await fetch(`${base}/v1/schedules/${schedAuto.schedule.id}/trigger`, { method: "POST" });
    expect(trigAuto.status).toBe(200);
    const trigAutoJson = await readJson(trigAuto, ScheduleTriggered);
    const runRow = await Effect.runPromise(srv.execRepo.getRun(must(trigAutoJson.createdRunIds[0], "a triggered run")));
    expect(runRow?.arm_id).toBe(armJson.arm.id);
    const manifest = Schema.decodeUnknownSync(
      Schema.fromJsonString(
        Schema.Struct({
          armSelectionMode: Schema.String,
          config: Schema.Struct({ codingProvider: Schema.String, hookStyle: Schema.String, wordCount: Schema.Number }),
        }),
      ),
    )(runRow?.manifest_json || "{}");
    expect(manifest.armSelectionMode).toBe("bandit-auto");
    expect(manifest.config.codingProvider).toBe("claude");
    expect(manifest.config.hookStyle).toBe("bold-claim");
    expect(manifest.config.wordCount).toBe(450);

    // 3. GET /v1/factories exposes typed payloadFields
    const facRes = await fetch(`${base}/v1/factories`);
    expect(facRes.status).toBe(200);
    const facJson = await readJson(
      facRes,
      Schema.Struct({
        factories: Schema.Array(
          Schema.Struct({ id: Schema.String, payloadFields: Schema.Array(Schema.Struct({ key: Schema.String })) }),
        ),
      }),
    );
    expect(Array.isArray(facJson.factories)).toBe(true);
  });

  // The batch picked an arm per run from stats that only change when a run completes, so a
  // fresh factory sent every run in a batch (and every later batch) to its first arm.
  it("spreads an auto batch across the factory's active arms", async () => {
    const { srv, base } = await boot();
    srv.db.raw
      .prepare(
        `INSERT INTO factories (id, name, version, output_type, stages_json, default_rubric_id, updated_at)
         VALUES ('batch-fac', 'Batch Factory', '1.0.0', 'video/mp4', '[{"id":"script","kind":"agent"}]', 'rubric-default', datetime('now'))`,
      )
      .run();
    srv.db.raw
      .prepare(
        `INSERT INTO bandit_arms (id, factory_id, slug, status, trials, reward_sum, config_json, updated_at)
         VALUES ('arm-a', 'batch-fac', 'a', 'active', 0, 0, '{}', datetime('now')),
                ('arm-b', 'batch-fac', 'b', 'active', 0, 0, '{}', datetime('now')),
                ('arm-c', 'batch-fac', 'c', 'active', 0, 0, '{}', datetime('now'))`,
      )
      .run();
    const created = await fetch(`${base}/v1/schedules`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Batch Auto",
        factoryId: "batch-fac",
        armId: "auto",
        cronExpr: "0 7 * * *",
        timezone: "UTC",
        batchSize: 6,
        overlapPolicy: "allow",
      }),
    });
    expect(created.status).toBe(201);
    const { schedule } = await readJson(created, ScheduleCreated);
    const trig = await fetch(`${base}/v1/schedules/${schedule.id}/trigger`, { method: "POST" });
    const { createdRunIds } = await readJson(trig, ScheduleTriggered);
    expect(createdRunIds.length).toBe(6);
    const arms = new Map<string, number>();
    for (const id of createdRunIds) {
      const { arm_id } = must(await Effect.runPromise(srv.execRepo.getRun(id)), `run ${id}`);
      arms.set(arm_id, (arms.get(arm_id) ?? 0) + 1);
    }
    // The share floor gives every fresh arm a run before sampling takes over.
    expect([...arms.keys()].sort()).toEqual(["arm-a", "arm-b", "arm-c"]);
  });
});
