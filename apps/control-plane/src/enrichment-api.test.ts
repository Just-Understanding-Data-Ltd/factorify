import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { postJson, readJson, testServers } from "./test-http";

const EnrichmentUpserted = Schema.Struct({ ok: Schema.Boolean, cached: Schema.Boolean });

describe("Enrichment API", () => {
  const { boot } = testServers();

  it("content-hash caches enrichments and emits run_enriched", async () => {
    const { base } = await boot();

    await postJson(`${base}/v1/queues/default/push`, {
      factoryId: "example-editorial",
      items: [{ runId: "enr_r1", title: "Run 1", payloadJson: '{"n":1}' }],
    });

    const first = await readJson(
      postJson(`${base}/v1/runs/enr_r1/enrichments`, {
        enricherId: "custom-features-v1",
        artifactSha256: "abc123",
        transcriptText: "Welcome to our quick walkthrough.",
        tags: ["clear-hook", "concise"],
        featuresJson: '{"speakingWpm":148,"sceneCuts":4}',
      }),
      EnrichmentUpserted,
    );
    expect(first.ok).toBe(true);
    expect(first.cached).toBe(false);

    // The same (runId, enricherId, artifactSha256, schemaVersion) hits the cache
    const second = await readJson(
      postJson(`${base}/v1/runs/enr_r1/enrichments`, {
        enricherId: "custom-features-v1",
        artifactSha256: "abc123",
        tags: ["clear-hook", "concise"],
      }),
      EnrichmentUpserted,
    );
    expect(second.cached).toBe(true);

    // The run_enriched instrumentation event is stored
    const evs = await readJson(
      fetch(`${base}/v1/events/log?runId=enr_r1&eventType=run_enriched`),
      Schema.Struct({ events: Schema.Array(Schema.JsonObject) }),
    );
    expect(evs.events.length).toBeGreaterThanOrEqual(1);
  });
});
