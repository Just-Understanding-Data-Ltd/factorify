import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { signWebhookPayload } from "@tx-agent-kit/factories/testing";
import { must } from "@tx-agent-kit/testing/testing";
import { Enqueued, postJson, readJson, testServers, WebhookCreated } from "./test-http";

const ManifestConfig = Schema.fromJsonString(
  Schema.Struct({ config: Schema.optional(Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number]))) }),
);

// Without it every arm runs the same treatment while the bandit credits them separately.
describe("arm config reaches the run", () => {
  const { boot } = testServers();

  it("queue push and webhook runs carry the arm's config", async () => {
    const { srv, base } = await boot({ dbPath: ":memory:" });
    srv.db.raw
      .prepare(
        `INSERT INTO factories (id, name, version, output_type, workflow_name, workflow_version, default_rubric_id, updated_at)
         VALUES ('arm-fac', 'Arm Factory', '1.0.0', 'image/carousel', 'article', 1, 'rubric-default', datetime('now'))`,
      )
      .run();
    srv.db.raw
      .prepare(
        `INSERT INTO bandit_arms (id, factory_id, slug, status, trials, reward_sum, config_json, updated_at)
         VALUES ('arm-eight', 'arm-fac', 'eight-slides', 'active', 0, 0, '{"role":"explore","slideCount":8}', datetime('now'))`,
      )
      .run();
    const configOf = async (runId: string) =>
      Schema.decodeUnknownSync(ManifestConfig)((await Effect.runPromise(srv.execRepo.getRun(runId)))?.manifest_json ?? "{}")
        .config;

    const push = await postJson(`${base}/v1/queues/default/push`, { factoryId: "arm-fac", armId: "eight-slides", items: [{ title: "Ratios", payloadJson: "{}" }] });
    expect(push.status).toBe(200);
    const pushed = await readJson(push, Enqueued);
    expect((await configOf(must(pushed.enqueued[0], "an enqueued run")))?.slideCount).toBe(8);

    const wh = await postJson(`${base}/v1/webhooks`, { name: "Hook", factoryId: "arm-fac", queueId: "default", armId: "arm-eight" });
    expect(wh.status).toBe(201);
    const { trigger, signingSecretOnce } = await readJson(wh, WebhookCreated);
    const body = JSON.stringify({ topic: "Fractions" });
    const delivered = await fetch(`${base}${trigger.ingestPath}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-factorify-signature": signWebhookPayload(body, signingSecretOnce), "x-delivery-id": "d1" },
      body,
    });
    expect(delivered.status).toBeLessThan(300);
    const { runId } = await readJson(delivered, Schema.Struct({ runId: Schema.String }));
    expect((await configOf(runId))?.slideCount).toBe(8);
  });
});
