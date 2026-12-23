import { Schema } from "effect";
import { must } from "@factorify/testing/testing";
import { describe, expect, it } from "vitest";
import { Enqueued, postJson, readJson, testServers } from "./test-http";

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
    const r1 = await postJson(`${base}/v1/events/ingest`, mkEvt("control-plane", "run_passed"), { Authorization: `Bearer ${token}` });
    expect(r1.status).toBe(401);

    // What the control plane reads back to decide on proposals is its own to say, whoever holds the token.
    for (const eventType of ["gepa_candidate_created", "gepa_candidate_refused", "gepa_proposal_skipped"]) {
      const own = await postJson(`${base}/v1/events/ingest`, mkEvt("studio-worker", eventType), { Authorization: `Bearer ${token}` });
      expect(own.status, eventType).toBe(401);
    }

    // cli source rejected without bearer token, also from a caller that says in the body it is a worker
    for (const claimed of [{}, { caller: "worker" }]) {
      const r2 = await postJson(`${base}/v1/events/ingest`, { ...mkEvt("cli", "run_created"), ...claimed });
      expect(r2.status).toBe(401);
    }

    // workbench source rejected for non-ui event types
    const r3 = await postJson(`${base}/v1/events/ingest`, mkEvt("workbench", "andon_triggered"));
    expect(r3.status).toBe(401);

    // workbench source allowed for ui_page_viewed, and future occurredAt is clamped
    const r4 = await postJson(`${base}/v1/events/ingest`, mkEvt("workbench", "ui_page_viewed", "2099-12-31T23:59:59.000Z"));
    expect(r4.status).toBe(201);
    const log = await readJson(
      fetch(`${base}/v1/events/log?eventType=ui_page_viewed`),
      Schema.Struct({ events: Schema.Array(Schema.Struct({ occurred_at: Schema.String })) }),
    );
    expect(log.events[0]?.occurred_at.startsWith("2099")).toBe(false);
  });

  it("enforces Bearer auth, JSON validation and non-destructive partial upserts on enrichments", async () => {
    const { base } = await boot();
    const pushRes = await readJson(
      postJson(`${base}/v1/queues/default/push`, {
        factoryId: "example-editorial",
        items: [{ title: "Enrich Test", payloadJson: "{}" }],
      }),
      Enqueued,
    );
    const runId = must(pushRes.enqueued[0], "an enqueued run");

    // Unauthenticated POST rejected
    const unauth = await postJson(`${base}/v1/runs/${runId}/enrichments`, { enricherId: "core-media-probe", tags: ["video"] });
    expect(unauth.status).toBe(401);

    // Malformed featuresJson rejected
    const badJson = await postJson(`${base}/v1/runs/${runId}/enrichments`, { enricherId: "core-media-probe", featuresJson: "[1,2,3]" }, { Authorization: `Bearer ${token}` });
    expect(badJson.status).toBe(400);

    // Initial full upsert
    const ok1 = await postJson(`${base}/v1/runs/${runId}/enrichments`, {
      enricherId: "core-media-probe",
      artifactSha256: "abc123",
      tags: ["video", "9:16"],
      itemsJson: "[{\"mediaKind\":\"video\"}]",
      featuresJson: "{\"itemCount\":1}",
    }, { Authorization: `Bearer ${token}` });
    expect(ok1.status).toBe(201);

    // An upsert of only a transcript keeps the tags, itemsJson and featuresJson.
    const ok2 = await postJson(`${base}/v1/runs/${runId}/enrichments`, {
      enricherId: "core-media-probe",
      artifactSha256: "abc123",
      transcriptText: "Hello",
    }, { Authorization: `Bearer ${token}` });
    expect(ok2.status).toBe(201);

    const list = await readJson(
      fetch(`${base}/v1/runs/${runId}/enrichments`),
      Schema.Struct({
        enrichments: Schema.Array(
          Schema.Struct({ tags_json: Schema.String, features_json: Schema.String, transcript_text: Schema.String }),
        ),
      }),
    );
    expect(list.enrichments[0]?.tags_json).toBe('["video","9:16"]');
    expect(list.enrichments[0]?.features_json).toBe('{"itemCount":1}');
    expect(list.enrichments[0]?.transcript_text).toBe("Hello");
  });

  it("rejects an unknown ?bucket= with 400", async () => {
    const { base } = await boot();
    const badBucket = await fetch(`${base}/v1/runs?bucket=human_approval`);
    expect(badBucket.status).toBe(400);
  });
});
