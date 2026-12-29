import { Schema } from "effect";
import {
  DELIVERY_HEADER,
  EVENT_HEADER,
  OUTBOUND_WEBHOOK_EVENTS,
  OutboundWebhookCreateInputSchema,
  OutboundWebhookDeliverySchema,
  OutboundWebhookUpdateInputSchema,
  OutboundWebhookViewSchema,
  PING_EVENT,
  SIGNATURE_HEADER,
} from "@domains/audit/api";
import { contract, DELETE, Done, QueryWholeNumber, WRITE, WRITE_IDEMPOTENT } from "../../platform/contract";

const WebhookIdInput = Schema.Struct({ webhookId: Schema.String });

const WithSecret = Schema.Struct({
  webhook: OutboundWebhookViewSchema,
  signingSecretOnce: Schema.String.annotate({ description: "The secret that every delivery is signed with. It is told this once: keep it where the receiver reads it." }),
});

const MOST_DELIVERIES = 200;

export const listOutboundWebhooks = contract({
  id: "outboundWebhooks.list",
  summary: "List the outbound webhooks: who is told of what runs do. Signing secrets appear only as a hint.",
  details: "These call out, to a receiver of yours. The webhooks that start runs are the triggers of webhooks.list.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/outbound-webhooks" },
  input: Schema.Struct({}),
  output: Schema.Struct({ webhooks: Schema.Array(OutboundWebhookViewSchema) }),
});

export const createOutboundWebhook = contract({
  id: "outboundWebhooks.create",
  summary: "Have an address told when a run waits for a review, passes or fails. Its signing secret is returned this once.",
  details:
    `The events are ${OUTBOUND_WEBHOOK_EVENTS.join(", ")}. \`run.failed\` is every end but passing, and its \`status\` says which. ` +
    "With `workspaceId` only the runs of that workspace are told of, and with \"*\" or none every run. " +
    "A delivery is a POST of JSON: `id`, which stays the same when it is tried again, `type`, `createdAt` and `data`, which names the run, its factory, its workspace and its title, and what the event adds. " +
    `Its \`${EVENT_HEADER}\` header names the event, \`${DELIVERY_HEADER}\` the delivery, and \`${SIGNATURE_HEADER}\` is \`t=<seconds since 1970>,v1=<HMAC-SHA256 of "<t>.<body>" with the secret, in hex>\`: ` +
    "check it over the exact bytes of the body, and refuse a `t` that is more than five minutes old. " +
    "Anything but a 2xx answer within ten seconds counts as failed. A redirect is not followed: a 3xx answer, like a 4xx answer other than 408, 425 and 429, gives the delivery up at once. " +
    "Any other failure is tried again up to seven times over a day, after which the webhook is turned off and an alert says so, as it is after twenty tries in a row that failed, of whatever deliveries. " +
    "What waited is kept, and outboundWebhooks.update with `enabled: true` turns it on again. A webhook gets its deliveries in the order of the events, one at a time, and may get one twice, so go by `id`. " +
    "Events from before the webhook was made, or from while it was off, are not sent. " +
    "The address may not lead to this machine or a private network unless the control plane was started with FACTORIFY_WEBHOOK_PRIVATE_ADDRESSES=1.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/outbound-webhooks", successStatus: 201, otherStatuses: { 409: "There are as many outbound webhooks as there may be. Delete one first" } },
  input: OutboundWebhookCreateInputSchema,
  output: WithSecret,
  effects: WRITE,
});

export const getOutboundWebhook = contract({
  id: "outboundWebhooks.get",
  summary: "Read one outbound webhook: where it sends, how the last try went and how much waits.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/outbound-webhooks/:webhookId" },
  input: WebhookIdInput,
  output: Schema.Struct({ webhook: OutboundWebhookViewSchema }),
});

export const updateOutboundWebhook = contract({
  id: "outboundWebhooks.update",
  summary: "Rename an outbound webhook, turn it off or on, or change its address, events, workspace or workbench address.",
  details: "A field that is left out stays as it is, and at least one is needed. Its signing secret stays: outboundWebhooks.rotateSecret gives it a new one. Turning it on again sends what waited, in order.",
  auth: "tailscale-operator",
  http: { method: "PUT", path: "/v1/outbound-webhooks/:webhookId" },
  input: Schema.Struct({ ...WebhookIdInput.fields, ...OutboundWebhookUpdateInputSchema.fields }),
  output: Schema.Struct({ webhook: OutboundWebhookViewSchema }),
  effects: WRITE_IDEMPOTENT,
});

export const deleteOutboundWebhook = contract({
  id: "outboundWebhooks.delete",
  summary: "Delete an outbound webhook, with what it was sent and what waited for it.",
  auth: "tailscale-operator",
  http: { method: "DELETE", path: "/v1/outbound-webhooks/:webhookId" },
  input: WebhookIdInput,
  output: Done,
  effects: DELETE,
});

export const rotateOutboundWebhookSecret = contract({
  id: "outboundWebhooks.rotateSecret",
  summary: "Give an outbound webhook a new signing secret, which is returned this once. The old one stops signing at once.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/outbound-webhooks/:webhookId/rotate-secret" },
  input: WebhookIdInput,
  output: WithSecret,
  // The old secret is gone for good, and a receiver that still checks with it refuses every delivery.
  effects: { ...WRITE, destructive: true },
});

export const listOutboundWebhookDeliveries = contract({
  id: "outboundWebhooks.listDeliveries",
  summary: "List what an outbound webhook was sent or is to be sent, the newest first, and how each try went.",
  details: "A delivery is kept for 30 days.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/outbound-webhooks/:webhookId/deliveries" },
  input: Schema.Struct({ ...WebhookIdInput.fields, limit: QueryWholeNumber(50, `How many, up to ${MOST_DELIVERIES}.`, MOST_DELIVERIES) }),
  output: Schema.Struct({ deliveries: Schema.Array(OutboundWebhookDeliverySchema) }),
});

export const pingOutboundWebhook = contract({
  id: "outboundWebhooks.ping",
  summary: `Send an outbound webhook a delivery of the type \`${PING_EVENT}\`, to see that its receiver is reached and checks the signature.`,
  details: "It is sent like any other, after what already waits. outboundWebhooks.listDeliveries shows how it went. A webhook that is turned off is sent nothing, so it is refused with 409.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/outbound-webhooks/:webhookId/ping", successStatus: 202, otherStatuses: { 409: "The webhook is turned off. Turn it on first" } },
  input: WebhookIdInput,
  output: Schema.Struct({ delivery: OutboundWebhookDeliverySchema }),
  effects: WRITE,
});

export const contracts = [
  listOutboundWebhooks,
  createOutboundWebhook,
  getOutboundWebhook,
  updateOutboundWebhook,
  deleteOutboundWebhook,
  rotateOutboundWebhookSecret,
  listOutboundWebhookDeliveries,
  pingOutboundWebhook,
] as const;
