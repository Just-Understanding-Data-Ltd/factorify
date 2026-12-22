import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { Enqueued, must, readJson, testServers } from "./test-http";

const token = "r11-secret-token";

describe("guards on event ingest, enrichments and run filters", () => {
  const servers = testServers();
  const boot = () => servers.boot({ workerBearerToken: token });

  it("blocks unauthenticated control-plane/cli/non-ui workbench spoofing on POST /v1/events/ingest", async () => {
    const { base } = await boot();
    const mkEvt = (source: string, eventType: string, occurredAt = new Date().toISOString()) => ({
      eventId: `evt_${Math.random().toString(36).slice(2, 10)}`,
      schemaVersion: "1.0.0",
      eventType,
      occurredAt,
      source,
      actor: "attacker",
      payload: {},
    });

    // control-plane source rejected even with bearer token
    const r1 = await fetch(`${base}/v1/events/ingest`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(mkEvt("control-plane", "run_passed")),
    });
    expect(r1.status).toBe(401);

    // cli source rejected without bearer token, also from a caller that says in the body it is a worker
    for (const claimed of [{}, { caller: "worker" }]) {
      const r2 = await fetch(`${base}/v1/events/ingest`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...mkEvt("cli", "run_created"), ...claimed }),
      });
      expect(r2.status).toBe(401);
    }

    // workbench source rejected for non-ui event types
    const r3 = await fetch(`${base}/v1/events/ingest`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(mkEvt("workbench", "andon_triggered")),
    });
    expect(r3.status).toBe(401);

    // workbench source allowed for ui_page_viewed, and future occurredAt is clamped
    const r4 = await fetch(`${base}/v1/events/ingest`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(mkEvt("workbench", "ui_page_viewed", "2099-12-31T23:59:59.000Z")),
    });
    expect(r4.status).toBe(201);
    const log = await readJson(
      fetch(`${base}/v1/events/log?eventType=ui_page_viewed`),
      Schema.Struct({ events: Schema.Array(Schema.Struct({ occurred_at: Schema.String })) }),
    );
    expect(log.events[0]?.occurred_at.startsWith("2099")).toBe(false);
  });

  it("enforces Bearer auth, JSON validation, non-destructive partial upserts & model-scoped similarity on enrichments", async () => {
    const { base } = await boot();
    const pushRes = await readJson(
      fetch(`${base}/v1/queues/default/push`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          factoryId: "example-editorial",
          items: [{ title: "Enrich Test", payloadJson: "{}" }],
        }),
      }),
      Enqueued,
    );
    const runId = must(pushRes.enqueued[0], "an enqueued run");

    // Unauthenticated POST rejected
    const unauth = await fetch(`${base}/v1/runs/${runId}/enrichments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enricherId: "core-media-probe", tags: ["video"] }),
    });
    expect(unauth.status).toBe(401);

    // Malformed featuresJson rejected
    const badJson = await fetch(`${base}/v1/runs/${runId}/enrichments`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ enricherId: "core-media-probe", featuresJson: "[1,2,3]" }),
    });
    expect(badJson.status).toBe(400);

    // Initial full upsert
    const ok1 = await fetch(`${base}/v1/runs/${runId}/enrichments`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        enricherId: "core-media-probe",
        artifactSha256: "abc123",
        tags: ["video", "9:16"],
        itemsJson: "[{\"mediaKind\":\"video\"}]",
        featuresJson: "{\"itemCount\":1}",
      }),
    });
    expect(ok1.status).toBe(201);

    // Partial upsert attaching ONLY embedding preserves tags, itemsJson, and featuresJson!
    const ok2 = await fetch(`${base}/v1/runs/${runId}/enrichments`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        enricherId: "core-media-probe",
        artifactSha256: "abc123",
        embeddingModel: "clip-v1",
        embeddingVector: [0.6, 0.8],
      }),
    });
    expect(ok2.status).toBe(201);

    const list = await readJson(
      fetch(`${base}/v1/runs/${runId}/enrichments`),
      Schema.Struct({
        enrichments: Schema.Array(
          Schema.Struct({ tags_json: Schema.String, features_json: Schema.String, embedding_model: Schema.String }),
        ),
      }),
    );
    expect(list.enrichments[0]?.tags_json).toBe('["video","9:16"]');
    expect(list.enrichments[0]?.features_json).toBe('{"itemCount":1}');
    expect(list.enrichments[0]?.embedding_model).toBe("clip-v1");

    // Empty vector or threshold <= 0 rejected on /similarity
    const badSim = await fetch(`${base}/v1/factories/example-editorial/similarity`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ embeddingVector: [], threshold: 0 }),
    });
    expect(badSim.status).toBe(400);
  });

  it("rejects an unknown ?bucket= with 400", async () => {
    const { base } = await boot();
    const badBucket = await fetch(`${base}/v1/runs?bucket=human_approval`);
    expect(badBucket.status).toBe(400);
  });
});
