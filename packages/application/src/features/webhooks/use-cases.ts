/**
 * Webhooks: signed inbound triggers that turn an outside event (a CMS publish, a form) into a run.
 * An operator creates, edits and removes triggers; a sender delivers to the ingest path, which
 * checks the HMAC signature over the exact body bytes, deduplicates and filters before enqueueing.
 */
import { Effect } from "effect";
import { newId } from "@factorify/runtime";
import { type ControlPlaneDeps, refuse, useCase } from "../../platform/use-case";
import * as contract from "./contract";

/** Take a delivery in, and announce the run it started, or that it was left out: a page that shows the trigger counts both. */
const deliver = (deps: Pick<ControlPlaneDeps, "webhooks" | "bus">, delivery: Parameters<ControlPlaneDeps["webhooks"]["ingestDelivery"]>[0]) =>
  deps.webhooks.ingestDelivery(delivery).pipe(
    Effect.tap((result) =>
      Effect.sync(() => {
        if (result.status === "enqueued") deps.bus.emit("run.created", { runId: result.runId ?? null, triggerId: delivery.triggerId });
        if (result.status === "filtered") deps.bus.emit("webhook.updated", { triggerId: delivery.triggerId });
      }),
    ),
    // Nothing is kept of a delivery that is refused, and its sender may be a service that tells nobody.
    Effect.tapError(({ code, message }) =>
      code === "bad_request" && delivery.testKey === undefined ? Effect.logWarning(`Webhook "${delivery.triggerId}" refused a delivery: ${message}`) : Effect.void,
    ),
  );

const triggerNotFound = () => refuse("not_found", "Webhook trigger not found");

export const listWebhooks = useCase({
  ...contract.listWebhooks,
  deps: ["webhooks"],
  run: (deps) => deps.webhooks.listTriggers().pipe(Effect.map((triggers) => ({ triggers }))),
});

export const createWebhook = useCase({
  ...contract.createWebhook,
  deps: ["webhooks", "auditLog", "bus"],
  run: (deps, input) =>
    Effect.gen(function* () {
      const created = yield* deps.webhooks.createTrigger(input);
      yield* deps.auditLog.record({
        actor: "operator",
        action: "webhook.created",
        resourceType: "webhook",
        resourceId: created.trigger.id,
        detail: { name: created.trigger.name, factoryId: created.trigger.factoryId },
      });
      deps.bus.emit("webhook.updated", { triggerId: created.trigger.id });
      return created;
    }),
});

export const ingestWebhook = useCase({
  ...contract.ingestWebhook,
  deps: ["webhooks", "bus"],
  run: (deps, { triggerId, rawBody, headers }) =>
    Effect.gen(function* () {
      const result = yield* deliver(deps, { triggerId, rawBody, headers });
      if (result.status === "not_found" || result.status === "unauthorized" || result.status === "disabled") {
        return result;
      }
      return { ok: true as const, ...result };
    }),
});

export const testWebhook = useCase({
  ...contract.testWebhook,
  deps: ["webhooks", "bus"],
  run: (deps, { triggerId, rawBody }) =>
    Effect.gen(function* () {
      const body =
        rawBody.trim() ||
        JSON.stringify({ event: "webhook.test", title: `Webhook test ${new Date().toISOString().slice(11, 19)}` });
      const result = yield* deliver(deps, { triggerId, rawBody: body, headers: {}, testKey: newId("test") });
      if (result.status === "not_found") return yield* triggerNotFound();
      return { ok: true as const, ...result };
    }),
});

export const listWebhookDeliveries = useCase({
  ...contract.listWebhookDeliveries,
  deps: ["webhooks"],
  run: (deps, { triggerId }) => deps.webhooks.listDeliveries(triggerId).pipe(Effect.map((deliveries) => ({ deliveries }))),
});

export const updateWebhook = useCase({
  ...contract.updateWebhook,
  deps: ["webhooks", "auditLog", "bus"],
  run: (deps, { triggerId, ...changes }) =>
    Effect.gen(function* () {
      const trigger = yield* deps.webhooks.updateTrigger(triggerId, changes);
      if (!trigger) return yield* triggerNotFound();
      yield* deps.auditLog.record({ actor: "operator", action: "webhook.updated", resourceType: "webhook", resourceId: triggerId, detail: { changed: Object.keys(changes).join(", ") } });
      deps.bus.emit("webhook.updated", { triggerId });
      return { trigger };
    }),
});

export const deleteWebhook = useCase({
  ...contract.deleteWebhook,
  deps: ["webhooks", "auditLog", "bus"],
  run: (deps, { triggerId }) =>
    Effect.gen(function* () {
      const deleted = yield* deps.webhooks.deleteTrigger(triggerId);
      if (!deleted) return yield* triggerNotFound();
      yield* deps.auditLog.record({ actor: "operator", action: "webhook.deleted", resourceType: "webhook", resourceId: triggerId });
      deps.bus.emit("webhook.updated", { triggerId });
      return { ok: true as const };
    }),
});

export const webhookUseCases = [
  listWebhooks,
  createWebhook,
  ingestWebhook,
  testWebhook,
  listWebhookDeliveries,
  updateWebhook,
  deleteWebhook,
] as const;
