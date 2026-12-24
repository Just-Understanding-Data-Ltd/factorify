import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { must } from "@factorify/testing/testing";
import { addArms, addFactories, boot, deliver, Enqueued, postJson, readJson, WebhookCreated } from "./testing";

const ManifestConfig = Schema.fromJsonString(
  Schema.Struct({ config: Schema.optional(Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number]))) }),
);

// Without it every arm runs the same treatment while the bandit credits them separately.
describe("arm config reaches the run", () => {
  it("queue push and webhook runs carry the arm's config", async () => {
    const { srv, base } = await boot({ dbPath: ":memory:" });
    await addFactories(srv.db, "arm-fac");
    addArms(srv.db, "arm-fac", { id: "arm-eight", slug: "eight-slides", config: { role: "explore", slideCount: 8 } });
    const configOf = async (runId: string) =>
      Schema.decodeUnknownSync(ManifestConfig)((await Effect.runPromise(srv.dispatch.getRun(runId)))?.manifest_json ?? "{}")
        .config;

    const push = await postJson(`${base}/v1/queues/default/push`, { factoryId: "arm-fac", armId: "eight-slides", items: [{ title: "Ratios", payloadJson: "{}" }] });
    expect(push.status).toBe(200);
    const pushed = await readJson(push, Enqueued);
    expect((await configOf(must(pushed.enqueued[0], "an enqueued run")))?.slideCount).toBe(8);

    const wh = await postJson(`${base}/v1/webhooks`, { name: "Hook", factoryId: "arm-fac", queueId: "default", armId: "arm-eight" });
    expect(wh.status).toBe(201);
    const delivered = await deliver(base, await readJson(wh, WebhookCreated), { topic: "Fractions" }, { "x-delivery-id": "d1" });
    expect(delivered.status).toBeLessThan(300);
    const { runId } = await readJson(delivered, Schema.Struct({ runId: Schema.String }));
    expect((await configOf(runId))?.slideCount).toBe(8);
  });
});
