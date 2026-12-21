/**
 * Webhooks: signed inbound triggers that turn an outside event (a CMS publish, a form) into a run.
 * An operator creates, edits and removes triggers; a sender delivers to the ingest path, which
 * checks the HMAC signature over the exact body bytes, deduplicates and filters before enqueueing.
 */
import { Effect } from "effect";
import { type WebhookTriggerError } from "@tx-agent-kit/factories";
import { ControlPlaneError } from "../schemas";
import { useCase } from "../use-case";
import * as contract from "../catalog/webhooks";

const triggerNotFound = () => new ControlPlaneError({ code: "not_found", message: "Webhook trigger not found" });

const fromWebhookError = ({ code, message }: WebhookTriggerError) => new ControlPlaneError({ code, message });

export const listWebhooks = useCase({
  ...contract.listWebhooks,
  deps: ["webhooks"],
  run: (deps) =>
    deps.webhooks.listTriggers().pipe(
      Effect.mapError(fromWebhookError),
      Effect.map((triggers) => ({ triggers })),
    ),
});

export const createWebhook = useCase({
  ...contract.createWebhook,
  deps: ["webhooks", "enterpriseRepo", "bus"],
  run: (deps, input) =>
    Effect.gen(function* () {
      const created = yield* deps.webhooks.createTrigger(input).pipe(Effect.mapError(fromWebhookError));
      yield* deps.enterpriseRepo.recordAudit({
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
      const result = yield* deps.webhooks
        .ingestDelivery({ triggerId, rawBody, headers })
        .pipe(Effect.mapError(fromWebhookError));
      if (result.status === "not_found" || result.status === "unauthorized" || result.status === "disabled") {
        return result;
      }
      if (result.status === "enqueued") deps.bus.emit("run.created", { runId: result.runId ?? null, triggerId });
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
      const signature = yield* deps.webhooks.signForTest(triggerId, body).pipe(Effect.mapError(fromWebhookError));
      if (!signature) return yield* triggerNotFound();
      const result = yield* deps.webhooks
        .ingestDelivery({
          triggerId,
          rawBody: body,
          headers: { "x-factorify-signature": signature, "x-delivery-id": `test_${Date.now()}` },
          skipSignatureCheck: true,
        })
        .pipe(Effect.mapError(fromWebhookError));
      if (result.status === "enqueued") deps.bus.emit("run.created", { runId: result.runId ?? null, triggerId });
      return { ok: true as const, ...result };
    }),
});

export const listWebhookDeliveries = useCase({
  ...contract.listWebhookDeliveries,
  deps: ["webhooks"],
  run: (deps, { triggerId }) =>
    deps.webhooks.listDeliveries(triggerId).pipe(
      Effect.mapError(fromWebhookError),
      Effect.map((deliveries) => ({ deliveries })),
    ),
});

export const updateWebhook = useCase({
  ...contract.updateWebhook,
  deps: ["webhooks", "bus"],
  run: (deps, { triggerId, ...changes }) =>
    Effect.gen(function* () {
      const trigger = yield* deps.webhooks.updateTrigger(triggerId, changes).pipe(Effect.mapError(fromWebhookError));
      if (!trigger) return yield* triggerNotFound();
      deps.bus.emit("webhook.updated", { triggerId });
      return { trigger };
    }),
});

export const deleteWebhook = useCase({
  ...contract.deleteWebhook,
  deps: ["webhooks", "bus"],
  run: (deps, { triggerId }) =>
    Effect.gen(function* () {
      const deleted = yield* deps.webhooks.deleteTrigger(triggerId).pipe(Effect.mapError(fromWebhookError));
      if (!deleted) return yield* triggerNotFound();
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
