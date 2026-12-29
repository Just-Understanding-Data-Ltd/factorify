/**
 * Outbound webhooks: an operator names an address that is told when a run waits for a review, passes or fails. Here
 * they are set up and looked at. Telling them is the control plane's own work, in workflows/outbound-webhooks.
 */
import { Clock, Effect } from "effect";
import { type ControlPlaneDeps, refuse, useCase } from "../../platform/use-case";
import * as contract from "./contract";

const now = Effect.map(Clock.currentTimeMillis, (ms) => new Date(ms).toISOString());

/** Keep what an operator did to a webhook. The secret is never part of it. */
const audited = (deps: Pick<ControlPlaneDeps, "auditLog">, action: "created" | "updated" | "deleted" | "secret_rotated", webhookId: string, detail: object = {}) =>
  deps.auditLog.record({ actor: "operator", action: `outbound_webhook.${action}`, resourceType: "outbound_webhook", resourceId: webhookId, detail });

export const listOutboundWebhooks = useCase({
  ...contract.listOutboundWebhooks,
  deps: ["outboundWebhooks"],
  run: (deps) => deps.outboundWebhooks.list().pipe(Effect.map((webhooks) => ({ webhooks }))),
});

/**
 * Refuse an address that nothing would ever be sent to, because its name leads to a private network: now, to whoever
 * sets the webhook up, and not by the first delivery, which nobody may look at.
 */
const reachable = (deps: Pick<ControlPlaneDeps, "webhookSender">, url: string | undefined) =>
  url === undefined
    ? Effect.void
    : deps.webhookSender.refusalOf(url).pipe(Effect.flatMap((refusal) => (refusal === undefined ? Effect.void : refuse("bad_request", refusal))));

/** Where a webhook is sent, without the path: that often holds a key of the receiver's, which the log of what was done is no place for. */
const originOf = (url: string): string => (URL.canParse(url) ? new URL(url).origin : "");

export const createOutboundWebhook = useCase({
  ...contract.createOutboundWebhook,
  deps: ["outboundWebhooks", "auditLog", "webhookSender"],
  run: (deps, input) =>
    Effect.gen(function* () {
      yield* reachable(deps, input.url);
      const created = yield* deps.outboundWebhooks.create(input, yield* now);
      const { id, name, url, workspaceId, events } = created.webhook;
      yield* audited(deps, "created", id, { name, sentTo: originOf(url), workspaceId, events: events.join(", ") });
      return created;
    }),
});

export const getOutboundWebhook = useCase({
  ...contract.getOutboundWebhook,
  deps: ["outboundWebhooks"],
  run: (deps, { webhookId }) => deps.outboundWebhooks.read(webhookId).pipe(Effect.map((webhook) => ({ webhook }))),
});

export const updateOutboundWebhook = useCase({
  ...contract.updateOutboundWebhook,
  deps: ["outboundWebhooks", "auditLog", "webhookSender"],
  run: (deps, { webhookId, ...changes }) =>
    Effect.gen(function* () {
      yield* reachable(deps, changes.url);
      const webhook = yield* deps.outboundWebhooks.update(webhookId, changes, yield* now);
      yield* audited(deps, "updated", webhookId, { changed: Object.keys(changes).join(", ") });
      return { webhook };
    }),
});

export const deleteOutboundWebhook = useCase({
  ...contract.deleteOutboundWebhook,
  deps: ["outboundWebhooks", "auditLog"],
  run: (deps, { webhookId }) =>
    Effect.gen(function* () {
      if (!(yield* deps.outboundWebhooks.remove(webhookId))) return yield* refuse("not_found", `There is no outbound webhook "${webhookId}"`);
      yield* audited(deps, "deleted", webhookId);
      return { ok: true as const };
    }),
});

export const rotateOutboundWebhookSecret = useCase({
  ...contract.rotateOutboundWebhookSecret,
  deps: ["outboundWebhooks", "auditLog"],
  run: (deps, { webhookId }) =>
    Effect.gen(function* () {
      const rotated = yield* deps.outboundWebhooks.rotateSecret(webhookId, yield* now);
      yield* audited(deps, "secret_rotated", webhookId);
      return rotated;
    }),
});

export const listOutboundWebhookDeliveries = useCase({
  ...contract.listOutboundWebhookDeliveries,
  deps: ["outboundWebhooks"],
  run: (deps, { webhookId, limit }) => deps.outboundWebhooks.deliveries(webhookId, limit).pipe(Effect.map((deliveries) => ({ deliveries }))),
});

export const pingOutboundWebhook = useCase({
  ...contract.pingOutboundWebhook,
  deps: ["outboundWebhooks"],
  run: (deps, { webhookId }) =>
    Effect.gen(function* () {
      return { delivery: yield* deps.outboundWebhooks.ping(webhookId, yield* now) };
    }),
});

export const outboundWebhookUseCases = [
  listOutboundWebhooks,
  createOutboundWebhook,
  getOutboundWebhook,
  updateOutboundWebhook,
  deleteOutboundWebhook,
  rotateOutboundWebhookSecret,
  listOutboundWebhookDeliveries,
  pingOutboundWebhook,
] as const;
