import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { signWebhookPayload } from "@domains/factories/testing";
import { addFactories, postJson, readJson, testServers, WebhookCreated } from "./test-http";

describe("webhook runs with arm=auto", () => {
  const { boot } = testServers();

  // By raw reward totals the arm with the most trials would always win.
  it("arm=auto samples arms like schedules do instead of picking the largest reward total", async () => {
    const { srv, base } = await boot({ dbPath: ":memory:" });
    await addFactories(srv.db, "auto-fac");
    srv.db.raw
      .prepare(
        `INSERT INTO bandit_arms (id, factory_id, slug, status, trials, reward_sum, config_json, updated_at)
         VALUES ('arm-many', 'auto-fac', 'many', 'active', 100, 50, '{}', datetime('now')),
                ('arm-good', 'auto-fac', 'good', 'active', 20, 19, '{}', datetime('now'))`,
      )
      .run();
    const created = await postJson(`${base}/v1/webhooks`, { name: "Auto Hook", factoryId: "auto-fac", queueId: "default", armId: "auto" });
    expect(created.status).toBe(201);
    const { trigger, signingSecretOnce } = await readJson(created, WebhookCreated);
    const arms: Array<string> = [];
    for (let i = 0; i < 20; i += 1) {
      const body = JSON.stringify({ title: `Topic ${i}` });
      const res = await fetch(`${base}${trigger.ingestPath}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-factorify-signature": signWebhookPayload(body, signingSecretOnce),
          "x-delivery-id": `auto-${i}`,
        },
        body,
      });
      expect(res.status).toBe(201);
      const { runId } = await readJson(res, Schema.Struct({ runId: Schema.String }));
      const row = srv.db.raw.prepare("SELECT arm_id FROM factory_runs WHERE id = ?").get(runId);
      arms.push(Schema.decodeUnknownSync(Schema.Struct({ arm_id: Schema.String }))(row).arm_id);
    }
    // Mean 0.95 over 20 trials against 0.50 over 100: sampling sends nearly every delivery to arm-good.
    expect(arms.filter((a) => a === "arm-good").length).toBeGreaterThanOrEqual(15);
  });
});
