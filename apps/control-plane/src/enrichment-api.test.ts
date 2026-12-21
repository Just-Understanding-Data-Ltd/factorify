import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { readJson, testServers } from "./test-http";

const EnrichmentUpserted = Schema.Struct({ ok: Schema.Boolean, cached: Schema.Boolean });

describe("Round 10 Generic Core Enrichment Primitive & Multimodal Similarity API", () => {
  const { boot } = testServers();

  it("content-hash caches enrichments, emits run_enriched, and finds semantically similar outputs", async () => {
    const { base } = await boot();

    await fetch(`${base}/v1/queues/default/push`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        factoryId: "example-editorial",
        items: [
          { runId: "enr_r1", title: "Run 1", payloadJson: '{"n":1}' },
          { runId: "enr_r2", title: "Run 2", payloadJson: '{"n":2}' },
        ],
      }),
    });

    const first = await readJson(
      fetch(`${base}/v1/runs/enr_r1/enrichments`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enricherId: "custom-features-v1",
          artifactSha256: "abc123",
          transcriptText: "Welcome to our quick walkthrough.",
          tags: ["clear-hook", "concise"],
          featuresJson: '{"speakingWpm":148,"sceneCuts":4}',
          embeddingModel: "gemini-embedding-001",
          embeddingVector: [0.95, 0.05, 0.0],
        }),
      }),
      EnrichmentUpserted,
    );
    expect(first.ok).toBe(true);
    expect(first.cached).toBe(false);

    // The same (runId, enricherId, artifactSha256, schemaVersion) hits the cache
    const second = await readJson(
      fetch(`${base}/v1/runs/enr_r1/enrichments`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enricherId: "custom-features-v1",
          artifactSha256: "abc123",
          tags: ["clear-hook", "concise"],
        }),
      }),
      EnrichmentUpserted,
    );
    expect(second.cached).toBe(true);

    // A similarity lookup across the factory finds enr_r1
    const sim = await readJson(
      fetch(`${base}/v1/factories/example-editorial/similarity`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ embeddingVector: [0.94, 0.06, 0.0], threshold: 0.9, excludeRunId: "enr_r2" }),
      }),
      Schema.Struct({ matches: Schema.Array(Schema.Struct({ runId: Schema.String })) }),
    );
    expect(sim.matches.length).toBe(1);
    expect(sim.matches[0]?.runId).toBe("enr_r1");

    // The run_enriched instrumentation event is stored
    const evs = await readJson(
      fetch(`${base}/v1/events/log?runId=enr_r1&eventType=run_enriched`),
      Schema.Struct({ events: Schema.Array(Schema.JsonObject) }),
    );
    expect(evs.events.length).toBeGreaterThanOrEqual(1);
  });
});
