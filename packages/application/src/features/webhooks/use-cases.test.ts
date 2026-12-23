import { Effect, Logger } from "effect";
import { describe, expect, it } from "vitest";
import { makeAuditLog } from "@domains/audit";
import { pacingOff } from "@domains/bandit-arms/testing";
import { makeWebhookTriggers, signWebhookPayload } from "@domains/factories";
import { addFactories } from "../../workflows/run-workflow/testing";
import { createSecretsCipher } from "../../platform/db/secrets-crypto";
import { failureCode, openUseCaseTestDb } from "../../platform/testing";
import {
  createWebhook,
  deleteWebhook,
  ingestWebhook,
  listWebhookDeliveries,
  testWebhook,
  updateWebhook,
} from "./use-cases";

const setup = async () => {
  const testDb = await Effect.runPromise(openUseCaseTestDb());
  await Effect.runPromise(addFactories(testDb.db, "hook-fac"));
  const cipher = await Effect.runPromise(createSecretsCipher(":memory:"));
  const deps = {
    webhooks: makeWebhookTriggers(testDb.db.orm, cipher, pacingOff),
    auditLog: makeAuditLog(testDb.db.orm),
    bus: testDb.bus,
  };
  const { trigger, signingSecretOnce } = await Effect.runPromise(
    createWebhook.run(deps, { name: "CMS hook", factoryId: "hook-fac" }),
  );
  return { ...testDb, deps, trigger, signingSecretOnce };
};

// What the HTTP surface answers the sender for an ingest result.
const httpStatusOf = ingestWebhook.http.status;

describe("webhook use cases", () => {
  it("enqueues a delivery signed over its exact body, and refuses a bad signature without enqueueing", async () => {
    const { deps, events, auditFor, trigger, signingSecretOnce } = await setup();
    expect(auditFor(trigger.id)).toEqual(["webhook.created"]);
    const rawBody = JSON.stringify({ title: "From the CMS" });

    const refused = await Effect.runPromise(
      ingestWebhook.run(deps, { triggerId: trigger.id, rawBody, headers: { "x-factorify-signature": "sha256=0000" } }),
    );
    expect(refused).not.toHaveProperty("ok");
    expect(refused.status).toBe("unauthorized");
    expect(httpStatusOf?.(refused)).toBe(401);

    // Re-serialising the body would change the bytes and break the signature.
    const signed = { "x-factorify-signature": signWebhookPayload(rawBody, signingSecretOnce), "x-delivery-id": "d-1" };
    const enqueued = await Effect.runPromise(
      ingestWebhook.run(deps, { triggerId: trigger.id, rawBody, headers: signed }),
    );
    expect(enqueued).toMatchObject({ ok: true, status: "enqueued" });
    expect(httpStatusOf?.(enqueued)).toBe(201);
    expect(events.filter((e) => e.type === "run.created")).toHaveLength(1);

    const duplicate = await Effect.runPromise(
      ingestWebhook.run(deps, { triggerId: trigger.id, rawBody, headers: signed }),
    );
    expect(duplicate).toMatchObject({ ok: true, status: "duplicate" });
    expect(httpStatusOf?.(duplicate)).toBe(200);

    const missing = await Effect.runPromise(
      ingestWebhook.run(deps, { triggerId: "missing", rawBody, headers: signed }),
    );
    expect(httpStatusOf?.(missing)).toBe(404);

    const { deliveries } = await Effect.runPromise(listWebhookDeliveries.run(deps, { triggerId: trigger.id }));
    expect(deliveries.map((d) => [d.delivery_key, d.status, d.enqueued_run_id])).toEqual([
      ["d-1", "enqueued", enqueued.runId],
    ]);
  });

  it("writes to the log why a delivery was refused, since its sender alone is told and nothing is kept of it", async () => {
    const { db, deps, trigger, signingSecretOnce } = await setup();
    db.raw.exec(`UPDATE factories SET workflow_name = NULL, workflow_version = NULL`);
    const logged: Array<string> = [];
    const refused = <A, E>(call: Effect.Effect<A, E>) =>
      Effect.runPromise(Effect.flip(call).pipe(Effect.provideService(Logger.CurrentLoggers, new Set([Logger.make(({ message }) => logged.push(String(message)))]))));
    const headers = { "x-factorify-signature": signWebhookPayload("{}", signingSecretOnce) };
    const { message } = await refused(ingestWebhook.run(deps, { triggerId: trigger.id, rawBody: "{}", headers }));
    expect(logged).toEqual([`Webhook "${trigger.id}" refused a delivery: ${message}`]);
    // Whoever tests it is told.
    await refused(testWebhook.run(deps, { triggerId: trigger.id, rawBody: "{}" }));
    expect(logged).toHaveLength(1);
  });

  it("announces a delivery that its filter left out, so that a page that shows the trigger reads it again", async () => {
    const { deps, events, trigger } = await setup();
    await Effect.runPromise(updateWebhook.run(deps, { triggerId: trigger.id, filterRules: [{ path: "event", op: "eq", value: "post.published" }] }));
    const before = events.length;
    expect(await Effect.runPromise(testWebhook.run(deps, { triggerId: trigger.id, rawBody: "{}" }))).toMatchObject({ status: "filtered" });
    expect(events.slice(before).map((e) => [e.type, e.payload["triggerId"]])).toEqual([["webhook.updated", trigger.id]]);
  });

  it("a paused trigger refuses deliveries with 409", async () => {
    const { deps, trigger, signingSecretOnce } = await setup();
    const { trigger: paused } = await Effect.runPromise(
      updateWebhook.run(deps, { triggerId: trigger.id, enabled: false }),
    );
    expect(paused.enabled).toBe(false);
    const rawBody = "{}";
    const result = await Effect.runPromise(
      ingestWebhook.run(deps, {
        triggerId: trigger.id,
        rawBody,
        headers: { "x-factorify-signature": signWebhookPayload(rawBody, signingSecretOnce) },
      }),
    );
    expect(result.status).toBe("disabled");
    expect(httpStatusOf?.(result)).toBe(409);
  });

  it("a test delivery signs a default body when none is given, and a body that is not a JSON object is handled", async () => {
    const { deps, trigger } = await setup();
    const sent = await Effect.runPromise(testWebhook.run(deps, { triggerId: trigger.id, rawBody: "  " }));
    expect(sent).toMatchObject({ ok: true, status: "enqueued" });
    for (const rawBody of ["null", "[1,2]", "42"]) {
      expect(await Effect.runPromise(failureCode(testWebhook.run(deps, { triggerId: trigger.id, rawBody })))).toBe(
        "succeeded",
      );
    }
  });

  // @spec INV-DISPATCH-029
  it("sends the same test twice to a trigger that names its own headers", async () => {
    const { deps } = await setup();
    const { trigger } = await Effect.runPromise(
      createWebhook.run(deps, { name: "Hub", factoryId: "hook-fac", signatureHeader: "X-Hub-Signature-256", idempotencyHeader: "X-GitHub-Delivery" }),
    );
    const send = () => Effect.runPromise(testWebhook.run(deps, { triggerId: trigger.id, rawBody: '{"title":"Same"}' }));
    expect(await send()).toMatchObject({ ok: true, status: "enqueued" });
    expect(await send()).toMatchObject({ ok: true, status: "enqueued" });
  });

  it("records every change of a trigger, naming the fields and never their values, and answers not_found once it is deleted", async () => {
    const { db, deps, trigger } = await setup();
    await Effect.runPromise(updateWebhook.run(deps, { triggerId: trigger.id, name: "Renamed", enabled: false }));
    expect(await Effect.runPromise(deleteWebhook.run(deps, { triggerId: trigger.id }))).toEqual({ ok: true });
    expect(await Effect.runPromise(failureCode(deleteWebhook.run(deps, { triggerId: trigger.id })))).toBe("not_found");
    expect(
      await Effect.runPromise(failureCode(updateWebhook.run(deps, { triggerId: trigger.id, name: "Renamed" }))),
    ).toBe("not_found");
    expect(await Effect.runPromise(failureCode(testWebhook.run(deps, { triggerId: trigger.id, rawBody: "" })))).toBe(
      "not_found",
    );
    const entries = db.raw.prepare("SELECT action, resource_type, detail_json FROM audit_log WHERE resource_id = ? ORDER BY rowid").all(trigger.id);
    expect(entries.map((entry) => Object.values(entry))).toEqual([
      ["webhook.created", "webhook", '{"name":"CMS hook","factoryId":"hook-fac"}'],
      ["webhook.updated", "webhook", '{"changed":"name, enabled"}'],
      ["webhook.deleted", "webhook", "{}"],
    ]);
  });
});
