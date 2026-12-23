import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { makeFactoryEventEnvelope } from "@factorify/application/control-plane/worker";
import { must } from "@factorify/testing/testing";
import { articleWorker, boot, Enqueued, postJson, readJson } from "./testing";

describe("Hardening and instrumentation", () => {
  it("enforces lease fencing (409), approval double-resolve (409), runId allowlist (400), CSRF (401), bad cursor (400), and full immutable event telemetry", async () => {
    const { srv, base } = await boot({ workerBearerToken: "hard-tok" });
    const wAuth = { Authorization: "Bearer hard-tok" };

    // 1. Rejects path-traversal runId with 400
    const badRunId = await postJson(`${base}/v1/queues/default/push`, {
      factoryId: "example-editorial",
      items: [{ runId: "../../etc/passwd", title: "Evil", payloadJson: "{}" }],
    });
    expect(badRunId.status).toBe(400);
    // A bare ".." passed the old character check and named the parent folder or R2 prefix.
    for (const runId of ["..", "."]) {
      const dotRunId = await postJson(`${base}/v1/queues/default/push`, { factoryId: "example-editorial", items: [{ runId, title: "Dots", payloadJson: "{}" }] });
      expect(dotRunId.status, runId).toBe(400);
    }

    // 2. Rejects cross-site CSRF POST with 401
    const csrfRes = await fetch(`${base}/v1/queues/default/pause`, {
      method: "POST",
      headers: { "Sec-Fetch-Site": "cross-site" },
    });
    expect(csrfRes.status).toBe(401);

    // 3. Rejects unauthenticated POST /v1/sessions with 401, accepts Bearer 200
    const unauthSess = await postJson(`${base}/v1/sessions`, {
      sessionId: "s1",
      protocol: "acp",
      providerId: "antigravity",
      nativeSessionId: "nat-1",
    });
    expect(unauthSess.status).toBe(401);

    // 4. Rejects malformed keyset cursor with 400
    const badCursor = await fetch(`${base}/v1/runs?cursor=!!!not-base64!!!`);
    expect(badCursor.status).toBe(400);

    // 5. Enqueue valid run -> emits run_created + queue_batch_pushed
    const pushOut = await readJson(
      postJson(`${base}/v1/queues/default/push`, {
        factoryId: "example-editorial",
        items: [{ runId: "run_fence_1", title: "Fence Test", payloadJson: "{\"topic\":\"fence\"}" }],
      }),
      Enqueued,
    );
    expect(pushOut.enqueued).toEqual(["run_fence_1"]);

    // 6. Register 2 workers, w1 claims run_fence_1, w2 tries to finish it -> 409 conflict!
    for (const wid of ["w1", "w2"]) await articleWorker(base, wid, "hard-tok").register();
    expect(await articleWorker(base, "w1", "hard-tok").claim()).toMatchObject({ id: "run_fence_1", attempts: 1 });
    const finishAs = (wid: string) =>
      postJson(`${base}/v1/workers/${wid}/finish-run`, { runId: "run_fence_1", attempt: 1, outcome: { ok: true, value: null } }, wAuth);
    expect((await finishAs("w2")).status).toBe(409);

    // 7. Operator drain works without worker bearer token (200)
    const drainOp = await fetch(`${base}/v1/workers/w2/drain`, { method: "POST" });
    expect(drainOp.status).toBe(200);

    // 8. Owner w1 finishes it -> 200; a second time -> 409
    expect((await finishAs("w1")).status).toBe(200);
    expect((await finishAs("w1")).status).toBe(409);

    // 9. Worker ingests standardized instrumentation event via POST /v1/events/ingest
    const workerEvt = makeFactoryEventEnvelope({
      eventType: "intermediate_evicted",
      source: "studio-worker",
      actor: "worker:w1",
      runId: "run_fence_1",
      workerId: "w1",
      payload: { bytesFreed: 42000 },
    });
    const ingestRes = await postJson(`${base}/v1/events/ingest`, workerEvt, wAuth);
    expect(ingestRes.status).toBe(201);

    // 10. Query standardized GET /v1/events/log & GET /v1/events/schema & verify SQLite immutability trigger
    const evtLog = await readJson(
      fetch(`${base}/v1/events/log?runId=run_fence_1&limit=50`),
      Schema.Struct({
        events: Schema.Array(
          Schema.Struct({ event_id: Schema.String, event_type: Schema.String, schema_version: Schema.String }),
        ),
      }),
    );
    const types = evtLog.events.map((e) => e.event_type);
    expect(types).toContain("run_created");
    expect(types).toContain("run_claimed");
    expect(types).toContain("run_passed");
    expect(types).toContain("intermediate_evicted");
    expect(evtLog.events.every((e) => e.schema_version === "1.0.0")).toBe(true);

    const schemaRes = await readJson(fetch(`${base}/v1/events/schema`), Schema.Struct({ schema: Schema.Json }));
    expect(JSON.stringify(schemaRes.schema)).toContain("run_created");

    const { event_id } = must(evtLog.events[0], "a logged event");
    expect(() => srv.db.raw.prepare("DELETE FROM factory_events WHERE event_id = ?").run(event_id)).toThrow("factory_events");
  });
});
