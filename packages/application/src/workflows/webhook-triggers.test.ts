import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { pacingOff } from "@domains/bandit-arms/testing";
import { makeWebhookTriggers, signWebhookPayload } from "@domains/factories";
import { addFactories } from "./run-workflow/testing";
import { createSecretsCipher } from "../platform/db/secrets-crypto";
import { openTestDb } from "../platform/testing";

// The factories domain's webhook service against the live control-plane DDL: what a delivery
// writes to the trigger, the delivery log, the queue and the run it enqueues.

const RunRow = Schema.Struct({
  factory_id: Schema.String,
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

const setup = () => Effect.gen(function* () {
  const db = yield* openTestDb();
  yield* addFactories(db, "hook-fac");
  const cipher = yield* createSecretsCipher(":memory:");
  const webhooks = makeWebhookTriggers(db.orm, cipher, pacingOff);
  const { trigger, signingSecretOnce } = yield* webhooks.createTrigger({
    name: "CMS hook",
    factoryId: " hook-fac ",
    queueId: "hooks-q",
    filterRules: [{ path: "event", op: "eq", value: "post.published" }],
    payloadMap: [{ targetField: "topic", sourcePath: "data.title" }],
  });
  const sign = (text: string) => ({ "x-factorify-signature": signWebhookPayload(text, signingSecretOnce) });
  const deliver = (body: object, headers: Readonly<Record<string, string>> = {}) => {
    const rawBody = JSON.stringify(body);
    return webhooks.ingestDelivery({
      triggerId: trigger.id,
      rawBody,
      headers: { ...sign(rawBody), ...headers },
    });
  };
  const runOf = (id: string) => Schema.decodeUnknownSync(RunRow)(db.raw.prepare("SELECT * FROM factory_runs WHERE id = ?").get(id));
  return { db, webhooks, trigger, sign, deliver, runOf };
});

const published = { event: "post.published", data: { title: "Quadratic equations" } };

describe("webhook triggers service", () => {
  it.effect("enqueues a run on the trigger's own queue, and counts the delivery", () => Effect.gen(function* () {
    const { db, webhooks, trigger, deliver, runOf } = yield* setup();
    const outcome = yield* deliver(published);
    expect(outcome.status).toBe("enqueued");
    const runId = outcome.runId ?? "";
    const run = runOf(runId);
    expect(run).toMatchObject({ queue_id: "hooks-q", current_stage: "", status: "queued", root_run_id: runId });

    // With no idempotency header the delivery key is a hash of the exact body.
    const manifest = yield* Schema.decodeUnknownEffect(Manifest)(run.manifest_json);
    expect(manifest.trigger).toMatchObject({ kind: "webhook", triggerId: trigger.id });
    expect(manifest.trigger.deliveryKey).toMatch(/^sha_[0-9a-f]{24}$/);
    expect(manifest.payload).toEqual({ topic: "Quadratic equations" });

    expect(yield* Schema.decodeUnknownEffect(QueueRow)(db.raw.prepare("SELECT * FROM queues WHERE id = 'hooks-q'").get())).toEqual({
      max_concurrency: 3,
      cwnd: 1,
      ssthresh: 3,
    });

    // The same body again is the same delivery, and answers with the run it already made.
    expect(yield* deliver(published)).toMatchObject({ status: "duplicate", runId });
    const [view] = yield* webhooks.listTriggers();
    expect(view).toMatchObject({ factoryId: "hook-fac", totalDeliveries: 1, matchedDeliveries: 1 });
  }));

  it.effect("logs a filtered delivery without a run and without counting it as matched", () => Effect.gen(function* () {
    const { db, webhooks, trigger, deliver } = yield* setup();
    const outcome = yield* deliver({ event: "post.draft" }, { "x-delivery-id": "d-draft" });
    expect(outcome).toEqual({ status: "filtered", detail: 'Left out by the filter: event is "post.draft", not "post.published"' });
    const deliveries = yield* webhooks.listDeliveries(trigger.id);
    expect(deliveries.map((d) => [d.delivery_key, d.status, d.enqueued_run_id])).toEqual([["d-draft", "filtered", null]]);
    const [view] = yield* webhooks.listTriggers();
    expect(view).toMatchObject({ totalDeliveries: 1, matchedDeliveries: 0 });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM factory_runs").get()).toEqual({ n: 0 });
  }));

  it.effect("refuses a delivery once the factory row is gone, records none of it, and takes it when the factory is back", () => Effect.gen(function* () {
    const { db, webhooks, trigger, deliver } = yield* setup();
    db.raw.prepare("UPDATE factories SET id = 'moved' WHERE id = 'hook-fac'").run();
    expect(yield* Effect.flip(deliver(published))).toMatchObject({ code: "bad_request", message: 'There is no factory "hook-fac"' });
    expect(yield* webhooks.listDeliveries(trigger.id)).toEqual([]);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM factory_runs").get()).toEqual({ n: 0 });

    expect(yield* webhooks.listTriggers()).toMatchObject([{ obstacle: 'There is no factory "hook-fac"' }]);

    const orphan = yield* Effect.flip(webhooks.createTrigger({ name: "Orphan", factoryId: "hook-fac" }));
    expect(orphan).toMatchObject({ code: "bad_request", message: 'There is no factory "hook-fac"' });

    db.raw.prepare("UPDATE factories SET id = 'hook-fac' WHERE id = 'moved'").run();
    expect(yield* webhooks.listTriggers()).toMatchObject([{ obstacle: null }]);
    expect(yield* deliver(published)).toMatchObject({ status: "enqueued" });
  }));

  it.effect("is not made without a name", () => Effect.gen(function* () {
    const { webhooks } = yield* setup();
    expect(yield* Effect.flip(webhooks.createTrigger({ name: " ", factoryId: "hook-fac" }))).toMatchObject({ code: "bad_request", message: "A webhook needs a name" });
    expect(yield* webhooks.listTriggers()).toHaveLength(1);
  }));

  it.effect("is not made to read a header that no call can have", () => Effect.gen(function* () {
    const { webhooks } = yield* setup();
    const making = (headers: { readonly signatureHeader?: string; readonly idempotencyHeader?: string }) => webhooks.createTrigger({ name: "Hub", factoryId: "hook-fac", ...headers });
    expect(yield* Effect.flip(making({ signatureHeader: "X Signature" }))).toMatchObject({ code: "bad_request", message: '"x signature" cannot be the name of a header' });
    expect(yield* Effect.flip(making({ idempotencyHeader: "x-delivery:" }))).toMatchObject({ code: "bad_request", message: '"x-delivery:" cannot be the name of a header' });
    expect(yield* webhooks.listTriggers()).toHaveLength(1);
    // Left empty it is the one that a sender without its own uses.
    expect(yield* making({ signatureHeader: " X-Hub-Signature-256 ", idempotencyHeader: "" })).toMatchObject({ trigger: { signatureHeader: "x-hub-signature-256", idempotencyHeader: "x-delivery-id" } });
  }));

  it.effect("moves to another factory with the address and the secret that it has, and lets go of an arm of the old one", () => Effect.gen(function* () {
    const { db, webhooks, trigger, deliver, runOf } = yield* setup();
    yield* addFactories(db, "next-fac");
    const change = (patch: Parameters<typeof webhooks.updateTrigger>[1]) => webhooks.updateTrigger(trigger.id, patch);
    // The factory that it has already is no move.
    expect(yield* change({ factoryId: "hook-fac", armId: "arm-of-hook-fac" })).toMatchObject({ armId: "arm-of-hook-fac" });
    expect(yield* change({ factoryId: "hook-fac", name: "Renamed" })).toMatchObject({ name: "Renamed", armId: "arm-of-hook-fac" });

    expect(yield* Effect.flip(change({ factoryId: "nowhere" }))).toMatchObject({ code: "bad_request", message: 'There is no factory "nowhere"' });
    db.raw.prepare("DELETE FROM factories WHERE id = 'hook-fac'").run();
    expect(yield* change({ factoryId: "hook-fac", enabled: true })).toMatchObject({ obstacle: 'There is no factory "hook-fac"' });

    const { id, ingestPath, secretHint, queueId, filterRules } = trigger;
    expect(yield* change({ factoryId: " next-fac " })).toMatchObject({ id, ingestPath, secretHint, queueId, filterRules, factoryId: "next-fac", armId: "auto", obstacle: null });
    const { runId = "" } = yield* deliver(published);
    expect(runOf(runId)).toMatchObject({ factory_id: "next-fac", queue_id: "hooks-q" });
  }));

  // @spec INV-DISPATCH-118
  it.effect("puts each run in the workspace that it has when the call comes, and the runs it has made keep theirs", () => Effect.gen(function* () {
    const { db, webhooks, trigger, deliver } = yield* setup();
    const workspaceOf = (runId: string | undefined) => db.raw.prepare("SELECT workspace_id FROM factory_runs WHERE id = ?").get(runId ?? "")?.["workspace_id"];
    const change = (patch: Parameters<typeof webhooks.updateTrigger>[1]) => webhooks.updateTrigger(trigger.id, patch);
    const call = (title: string) => Effect.map(deliver({ ...published, data: { title } }), ({ runId }) => runId);
    expect(trigger.workspaceId).toBeNull();
    const free = yield* call("Tides");
    expect(yield* change({ workspaceId: "north" })).toMatchObject({ workspaceId: "north" });
    const north = yield* call("Moons");
    // A change that says nothing of it keeps it, and null takes it away.
    expect(yield* change({ name: "Renamed" })).toMatchObject({ workspaceId: "north" });
    const still = yield* call("Stars");
    expect(yield* change({ workspaceId: null })).toMatchObject({ workspaceId: null });
    const freeAgain = yield* call("Rocks");
    expect([free, north, still, freeAgain].map(workspaceOf)).toEqual([null, "north", "north", null]);

    const { trigger: made } = yield* webhooks.createTrigger({ name: "Of south", factoryId: "hook-fac", workspaceId: "south" });
    expect(made.workspaceId).toBe("south");
  }));

  it.effect("can be told later where in a call its values are, as long as the factory still gets what it needs", () => Effect.gen(function* () {
    const { db, webhooks, trigger, deliver, runOf } = yield* setup();
    const change = (patch: Parameters<typeof webhooks.updateTrigger>[1]) => webhooks.updateTrigger(trigger.id, patch);
    const payloadMap = [{ targetField: "topic", sourcePath: "post.name" }];
    expect(yield* change({ payloadMap })).toMatchObject({ payloadMap, filterRules: trigger.filterRules });
    expect(yield* change({ name: "Renamed" })).toMatchObject({ name: "Renamed", payloadMap });
    const { runId = "" } = yield* deliver({ ...published, post: { name: "Tides" } });
    expect((yield* Schema.decodeUnknownEffect(Manifest)(runOf(runId).manifest_json)).payload).toEqual({ topic: "Tides" });

    const input = { schema: { type: "object", properties: { topic: { type: "string" } }, required: ["topic"] }, definitions: {} };
    db.raw.prepare("UPDATE factories SET payload_schema_json = ? WHERE id = 'hook-fac'").run(JSON.stringify({ input }));
    const author = [{ targetField: "author", sourcePath: "post.by" }];
    expect(yield* Effect.flip(change({ payloadMap: author }))).toMatchObject({ code: "bad_request", message: 'Its payload map gives no "topic", which "hook-fac" needs' });
    expect((yield* webhooks.listTriggers())[0]).toMatchObject({ payloadMap });
    // Without one the whole call is what a run is given.
    expect(yield* change({ payloadMap: [] })).toMatchObject({ payloadMap: [], obstacle: null });
  }));

  // @spec INV-DISPATCH-029
  it.effect("takes a signed body once, whatever delivery id an unsigned header claims", () => Effect.gen(function* () {
    const { webhooks, trigger, deliver } = yield* setup();
    const first = yield* deliver(published, { "x-delivery-id": "d-1" });
    expect(first.status).toBe("enqueued");
    expect(yield* deliver(published, { "x-delivery-id": "d-2" })).toMatchObject({ status: "duplicate", runId: first.runId });
    expect(yield* deliver(published)).toMatchObject({ status: "duplicate", runId: first.runId });
    // Another trigger has a log of its own.
    const other = yield* webhooks.createTrigger({ name: "Other", factoryId: "hook-fac" });
    const rawBody = JSON.stringify(published);
    const headers = { "x-factorify-signature": signWebhookPayload(rawBody, other.signingSecretOnce), "x-delivery-id": "d-1" };
    expect(yield* webhooks.ingestDelivery({ triggerId: other.trigger.id, rawBody, headers })).toMatchObject({ status: "enqueued" });
    expect((yield* webhooks.listDeliveries(trigger.id)).map((d) => d.delivery_key)).toEqual(["d-1"]);
  }));

  // @spec INV-DISPATCH-029
  it.effect("takes one body again for each delivery id that the signature covers", () => Effect.gen(function* () {
    const { sign, deliver } = yield* setup();
    const signed = (id: string, as = id) => deliver(published, { ...sign(`${id}.${JSON.stringify(published)}`), "x-delivery-id": as });
    const first = yield* signed("d-1");
    const second = yield* signed("d-2");
    expect([first.status, second.status]).toEqual(["enqueued", "enqueued"]);
    expect(second.runId).not.toBe(first.runId);
    expect(yield* signed("d-1")).toMatchObject({ status: "duplicate", runId: first.runId });
    expect((yield* signed("d-1", "d-3")).status).toBe("unauthorized");
  }));

  // @spec INV-DISPATCH-029
  it.effect("takes a delivery id once, also when the sender changed the body before it tried again", () => Effect.gen(function* () {
    const { db, deliver } = yield* setup();
    const again = { ...published, attempt: 2 };
    const first = yield* deliver(published, { "x-delivery-id": "evt_1" });
    expect(first.status).toBe("enqueued");
    expect(yield* deliver(again, { "x-delivery-id": "evt_1" })).toMatchObject({ status: "duplicate", runId: first.runId });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM factory_runs").get()).toEqual({ n: 1 });
    // Nothing was recorded of that body, so it is a new delivery under an id of its own.
    expect((yield* deliver(again, { "x-delivery-id": "evt_2" })).status).toBe("enqueued");
  }));

  // @spec INV-DISPATCH-029
  it.effect("does not take a captured signature again by moving where the delivery id ends", () => Effect.gen(function* () {
    const { webhooks, trigger, sign, deliver } = yield* setup();
    const send = (rawBody: string, headers: Readonly<Record<string, string>>) =>
      webhooks.ingestDelivery({ triggerId: trigger.id, rawBody, headers });
    const withDot = { ...published, version: 1.5 };
    const first = yield* deliver(withDot);
    const [id = "", ...rest] = JSON.stringify(withDot).split(".");
    expect(yield* send(rest.join("."), { ...sign(JSON.stringify(withDot)), "x-delivery-id": id })).toMatchObject({ status: "duplicate", runId: first.runId });

    const signedText = `d-1.${JSON.stringify(published)}`;
    const second = yield* deliver(published, { ...sign(signedText), "x-delivery-id": "d-1" });
    expect(second.status).toBe("enqueued");
    expect(yield* send(signedText, sign(signedText))).toMatchObject({ status: "duplicate", runId: second.runId });
  }));

  // @spec INV-DISPATCH-029
  it.effect("sends a test as often as asked, and does not take the real delivery of that body for a duplicate", () => Effect.gen(function* () {
    const { webhooks, trigger, deliver } = yield* setup();
    const rawBody = JSON.stringify(published);
    const test = (testKey: string) => webhooks.ingestDelivery({ triggerId: trigger.id, rawBody, headers: {}, testKey });
    expect((yield* test("test_1")).status).toBe("enqueued");
    expect((yield* test("test_2")).status).toBe("enqueued");
    expect((yield* deliver(published, { "x-delivery-id": "d-1" })).status).toBe("enqueued");
  }));
});
