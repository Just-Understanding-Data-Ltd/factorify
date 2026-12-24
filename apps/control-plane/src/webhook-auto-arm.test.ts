import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { addArms, addFactories, boot, deliver, postJson, readJson, WebhookCreated } from "./testing";

describe("webhook runs with arm=auto", () => {
  // By raw reward totals the arm with the most trials would always win.
  it("arm=auto samples arms like schedules do instead of picking the largest reward total", async () => {
    const { srv, base } = await boot({ dbPath: ":memory:" });
    await addFactories(srv.db, "auto-fac");
    addArms(srv.db, "auto-fac", { id: "arm-many", trials: 100, reward: 50 }, { id: "arm-good", trials: 20, reward: 19 });
    const created = await postJson(`${base}/v1/webhooks`, { name: "Auto Hook", factoryId: "auto-fac", queueId: "default", armId: "auto" });
    expect(created.status).toBe(201);
    const hook = await readJson(created, WebhookCreated);
    const arms: Array<string> = [];
    for (let i = 0; i < 20; i += 1) {
      const res = await deliver(base, hook, { title: `Topic ${i}` }, { "x-delivery-id": `auto-${i}` });
      expect(res.status).toBe(201);
      const { runId } = await readJson(res, Schema.Struct({ runId: Schema.String }));
      const row = srv.db.raw.prepare("SELECT arm_id FROM factory_runs WHERE id = ?").get(runId);
      arms.push(Schema.decodeUnknownSync(Schema.Struct({ arm_id: Schema.String }))(row).arm_id);
    }
    // Mean 0.95 over 20 trials against 0.50 over 100: sampling sends nearly every delivery to arm-good.
    expect(arms.filter((a) => a === "arm-good").length).toBeGreaterThanOrEqual(15);
  });
});
