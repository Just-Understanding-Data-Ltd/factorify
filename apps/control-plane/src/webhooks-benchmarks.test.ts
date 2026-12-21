import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { signWebhookPayload } from "@tx-agent-kit/factories/testing";
import { WebhookCreated, readJson, testServers } from "./test-http";

const Delivery = Schema.Struct({ status: Schema.String });

describe("Signed Inbound Webhook Triggers & Offline Replay Benchmarks", () => {
  const servers = testServers();
  const boot = () => servers.boot({ dbPath: ":memory:" });

  it("verifies HMAC-SHA256 signatures, enforces idempotency & filters, and replays frozen runs offline without mutating live bandit trials", async () => {
    const { srv, base } = await boot();

    // Seed a factory + 2 bandit arms + 1 completed run
    srv.db.raw
      .prepare(
        `INSERT INTO factories (id, name, version, output_type, stages_json, default_rubric_id, updated_at)
         VALUES ('demo-fac', 'Demo Factory', '1.0.0', 'video/mp4', '[{"id":"script","kind":"agent"}]', 'rubric-default', datetime('now'))`,
      )
      .run();
    srv.db.raw
      .prepare(
        `INSERT INTO bandit_arms (id, factory_id, slug, status, trials, reward_sum, config_json, updated_at)
         VALUES ('arm-base', 'demo-fac', 'baseline', 'active', 10, 7.5, '{"prompt":"v1"}', datetime('now')),
                ('arm-cand', 'demo-fac', 'gepa-v2', 'candidate', 10, 9.2, '{"prompt":"v2"}', datetime('now'))`,
      )
      .run();
    srv.db.raw
      .prepare(
        `INSERT OR IGNORE INTO queues (id, status, cwnd, updated_at)
         VALUES ('default', 'active', 2, datetime('now'))`,
      )
      .run();

    // 1. Create Signed Webhook Trigger
    const whRes = await fetch(`${base}/v1/webhooks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "CMS Publish Hook",
        factoryId: "demo-fac",
        queueId: "default",
        filterRules: [{ path: "event", op: "eq", value: "post.published" }],
        payloadMap: [{ targetField: "topic", sourcePath: "data.title" }],
      }),
    });
    expect(whRes.status).toBe(201);
    const { trigger, signingSecretOnce } = await readJson(whRes, WebhookCreated);
    expect(signingSecretOnce.startsWith("whsec_")).toBe(true);

    // 2. Reject invalid HMAC signature
    const payloadStr = JSON.stringify({ event: "post.published", data: { title: "Quadratic Equations" } });
    const badSig = await fetch(`${base}${trigger.ingestPath}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-factorify-signature": "sha256=0000" },
      body: payloadStr,
    });
    expect(badSig.status).toBe(401);

    // 3. Accept valid HMAC signature & enqueue run
    const validSig = signWebhookPayload(payloadStr, signingSecretOnce);
    const goodRes = await fetch(`${base}${trigger.ingestPath}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-factorify-signature": validSig,
        "x-delivery-id": "deliv-101",
      },
      body: payloadStr,
    });
    expect(goodRes.status).toBe(201);
    const goodData = await readJson(goodRes, Schema.Struct({ status: Schema.String, runId: Schema.String }));
    expect(goodData.status).toBe("enqueued");
    expect(goodData.runId).toBeTruthy();

    // 4. Deduplicate replay of same delivery ID
    const dupRes = await fetch(`${base}${trigger.ingestPath}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-factorify-signature": validSig,
        "x-delivery-id": "deliv-101",
      },
      body: payloadStr,
    });
    expect(dupRes.status).toBe(200);
    expect((await readJson(dupRes, Delivery)).status).toBe("duplicate");

    // 5. Filter out non-matching event
    const filteredBody = JSON.stringify({ event: "post.draft", data: { title: "Ignore me" } });
    const filtRes = await fetch(`${base}${trigger.ingestPath}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-factorify-signature": signWebhookPayload(filteredBody, signingSecretOnce),
        "x-delivery-id": "deliv-102",
      },
      body: filteredBody,
    });
    expect(filtRes.status).toBe(200);
    expect((await readJson(filtRes, Delivery)).status).toBe("filtered");

    // 6. 1-Click Add Run to Benchmark (auto-creates factory suite) + Offline Replay across both arms
    const addCaseRes = await fetch(`${base}/v1/benchmarks/auto/cases`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runId: goodData.runId }),
    });
    expect(addCaseRes.status).toBe(201);
    const { suite } = await readJson(addCaseRes, Schema.Struct({ suite: Schema.Struct({ id: Schema.String }) }));

    const replayRes = await fetch(`${base}/v1/benchmarks/${suite.id}/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ armIds: ["arm-base", "arm-cand"] }),
    });
    expect(replayRes.status).toBe(200);
    const replayData = await readJson(
      replayRes,
      Schema.Struct({ matrix: Schema.Struct({ winnerArmId: Schema.String, armSummaries: Schema.Array(Schema.JsonObject) }) }),
    );
    expect(replayData.matrix.armSummaries).toHaveLength(2);
    expect(replayData.matrix.winnerArmId).toBe("arm-cand");

    // Verify offline replay did NOT mutate live bandit trials!
    const trialsAfter = Schema.decodeUnknownSync(Schema.Struct({ trials: Schema.Number }))(
      srv.db.raw.prepare("SELECT trials FROM bandit_arms WHERE id = 'arm-cand'").get(),
    );
    expect(trialsAfter.trials).toBe(10);

    // 7. 1-Click Promote Winner Arm -> activates candidate arm
    const promoRes = await fetch(`${base}/v1/benchmarks/${suite.id}/promote`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ armId: "arm-cand" }),
    });
    expect(promoRes.status).toBe(200);
    const statusAfter = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.String }))(
      srv.db.raw.prepare("SELECT status FROM bandit_arms WHERE id = 'arm-cand'").get(),
    );
    expect(statusAfter.status).toBe("active");
  });

  // arm=auto took ORDER BY reward_sum DESC: the arm with the most trials kept winning on raw
  // reward totals, and a better arm with fewer trials never got a delivery.
  it("arm=auto samples arms like schedules do instead of picking the largest reward total", async () => {
    const { srv, base } = await boot();
    srv.db.raw
      .prepare(
        `INSERT INTO factories (id, name, version, output_type, stages_json, default_rubric_id, updated_at)
         VALUES ('auto-fac', 'Auto Factory', '1.0.0', 'video/mp4', '[{"id":"script","kind":"agent"}]', 'rubric-default', datetime('now'))`,
      )
      .run();
    srv.db.raw
      .prepare(
        `INSERT INTO bandit_arms (id, factory_id, slug, status, trials, reward_sum, config_json, updated_at)
         VALUES ('arm-many', 'auto-fac', 'many', 'active', 100, 50, '{}', datetime('now')),
                ('arm-good', 'auto-fac', 'good', 'active', 20, 19, '{}', datetime('now'))`,
      )
      .run();
    const created = await fetch(`${base}/v1/webhooks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Auto Hook", factoryId: "auto-fac", queueId: "default", armId: "auto" }),
    });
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
