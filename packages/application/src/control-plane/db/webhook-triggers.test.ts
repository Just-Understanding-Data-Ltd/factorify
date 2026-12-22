import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { makeWebhookTriggers, signWebhookPayload } from "@tx-agent-kit/factories";
import { runMigrations } from "./migrations";
import { createSecretsCipher } from "./secrets-crypto";
import { openSqliteDb } from "./sqlite";

// The factories domain's webhook service against the live control-plane DDL: what a delivery
// writes to the trigger, the delivery log, the queue and the run it enqueues.

const RunRow = Schema.Struct({
  queue_id: Schema.String,
  current_stage: Schema.String,
  status: Schema.String,
  root_run_id: Schema.String,
  manifest_json: Schema.String,
});
const QueueRow = Schema.Struct({ max_concurrency: Schema.Number, cwnd: Schema.Number, ssthresh: Schema.Number });
const Manifest = Schema.fromJsonString(
  Schema.Struct({
    trigger: Schema.Struct({ kind: Schema.String, triggerId: Schema.String, deliveryKey: Schema.String }),
    payload: Schema.Struct({ topic: Schema.String }),
  }),
);

const setup = async () => {
  const db = await Effect.runPromise(openSqliteDb(":memory:"));
  await Effect.runPromise(runMigrations(db));
  db.raw
    .prepare(
      `INSERT INTO factories (id, name, version, output_type, workflow_name, workflow_version, default_rubric_id, updated_at)
       VALUES ('hook-fac', 'Hook Factory', '1', 'text/markdown', 'article', 1, 'rb', datetime('now'))`,
    )
    .run();
  const cipher = await Effect.runPromise(createSecretsCipher(":memory:"));
  const webhooks = makeWebhookTriggers(db.orm, cipher);
  const { trigger, signingSecretOnce } = await Effect.runPromise(
    webhooks.createTrigger({
      name: "CMS hook",
      factoryId: " hook-fac ",
      queueId: "hooks-q",
      filterRules: [{ path: "event", op: "eq", value: "post.published" }],
      payloadMap: [{ targetField: "topic", sourcePath: "data.title" }],
    }),
  );
  const deliver = (body: object, headers: Readonly<Record<string, string>> = {}) => {
    const rawBody = JSON.stringify(body);
    return Effect.runPromise(
      webhooks.ingestDelivery({
        triggerId: trigger.id,
        rawBody,
        headers: { "x-factorify-signature": signWebhookPayload(rawBody, signingSecretOnce), ...headers },
      }),
    );
  };
  const runOf = (id: string) => Schema.decodeUnknownSync(RunRow)(db.raw.prepare("SELECT * FROM factory_runs WHERE id = ?").get(id));
  return { db, webhooks, trigger, deliver, runOf };
};

const published = { event: "post.published", data: { title: "Quadratic equations" } };

describe("webhook triggers service", () => {
  it("enqueues a run on the trigger's own queue, and counts the delivery", async () => {
    const { db, webhooks, trigger, deliver, runOf } = await setup();
    const outcome = await deliver(published);
    expect(outcome.status).toBe("enqueued");
    const runId = outcome.runId ?? "";
    const run = runOf(runId);
    expect(run).toMatchObject({ queue_id: "hooks-q", current_stage: "", status: "queued", root_run_id: runId });

    // With no idempotency header the delivery key is a hash of the exact body.
    const manifest = Schema.decodeUnknownSync(Manifest)(run.manifest_json);
    expect(manifest.trigger).toMatchObject({ kind: "webhook", triggerId: trigger.id });
    expect(manifest.trigger.deliveryKey).toMatch(/^sha_[0-9a-f]{24}$/);
    expect(manifest.payload).toEqual({ topic: "Quadratic equations" });

    expect(Schema.decodeUnknownSync(QueueRow)(db.raw.prepare("SELECT * FROM queues WHERE id = 'hooks-q'").get())).toEqual({
      max_concurrency: 3,
      cwnd: 1,
      ssthresh: 3,
    });

    // The same body again is the same delivery, and answers with the run it already made.
    expect(await deliver(published)).toMatchObject({ status: "duplicate", runId });
    const [view] = await Effect.runPromise(webhooks.listTriggers());
    expect(view).toMatchObject({ factoryId: "hook-fac", totalDeliveries: 1, matchedDeliveries: 1 });
    db.raw.close();
  });

  it("logs a filtered delivery without a run and without counting it as matched", async () => {
    const { db, webhooks, trigger, deliver } = await setup();
    const outcome = await deliver({ event: "post.draft" }, { "x-delivery-id": "d-draft" });
    expect(outcome).toEqual({ status: "filtered", detail: "Filtered out (failed rule: event == post.published)" });
    const deliveries = await Effect.runPromise(webhooks.listDeliveries(trigger.id, 0));
    expect(deliveries.map((d) => [d.delivery_key, d.status, d.enqueued_run_id])).toEqual([["d-draft", "filtered", null]]);
    const [view] = await Effect.runPromise(webhooks.listTriggers());
    expect(view).toMatchObject({ totalDeliveries: 1, matchedDeliveries: 0 });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM factory_runs").get()).toEqual({ n: 0 });
    db.raw.close();
  });

  it("refuses a delivery once the factory row is gone, records none of it, and takes it when the factory is back", async () => {
    const { db, webhooks, trigger, deliver } = await setup();
    db.raw.prepare("UPDATE factories SET id = 'moved' WHERE id = 'hook-fac'").run();
    await expect(deliver(published)).rejects.toMatchObject({ code: "bad_request", message: 'There is no factory "hook-fac"' });
    expect(await Effect.runPromise(webhooks.listDeliveries(trigger.id, 0))).toEqual([]);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM factory_runs").get()).toEqual({ n: 0 });

    const orphan = await Effect.runPromise(Effect.flip(webhooks.createTrigger({ name: "Orphan", factoryId: "hook-fac" })));
    expect(orphan).toMatchObject({ code: "bad_request", message: 'There is no factory "hook-fac"' });

    db.raw.prepare("UPDATE factories SET id = 'hook-fac' WHERE id = 'moved'").run();
    expect(await deliver(published)).toMatchObject({ status: "enqueued" });
    db.raw.close();
  });
});
