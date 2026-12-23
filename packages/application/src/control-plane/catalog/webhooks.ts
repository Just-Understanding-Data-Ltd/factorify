import { Schema } from "effect";
import {
  WebhookDeliveryOutcomeSchema,
  WebhookDeliverySchema,
  type WebhookDeliveryStatus,
  WebhookFilterRuleSchema,
  WebhookPayloadMapEntrySchema,
  WebhookTriggerViewSchema,
} from "@domains/factories/api";
import { contract, DELETE, SPENDS, WRITE, WRITE_IDEMPOTENT } from "./contract";

const TriggerIdInput = Schema.Struct({ triggerId: Schema.String });

/** How each delivery outcome answers the sender: a refusal tells it whether retrying can help. */
const DELIVERY_HTTP_STATUS = {
  enqueued: 201,
  filtered: 200,
  duplicate: 200,
  unauthorized: 401,
  disabled: 409,
  not_found: 404,
} as const satisfies Record<WebhookDeliveryStatus, number>;

export const listWebhooks = contract({
  id: "webhooks.list",
  summary: "List every webhook trigger. Signing secrets appear only as a hint.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/webhooks" },
  input: Schema.Struct({}),
  output: Schema.Struct({ triggers: Schema.Array(WebhookTriggerViewSchema) }),
});

export const createWebhook = contract({
  id: "webhooks.create",
  summary: "Create a signed webhook trigger for a factory. Its signing secret is returned this once.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/webhooks", successStatus: 201 },
  input: Schema.Struct({
    name: Schema.String,
    factoryId: Schema.String,
    queueId: Schema.optionalKey(Schema.String),
    armId: Schema.optionalKey(Schema.String),
    signingSecret: Schema.optionalKey(Schema.String),
    signatureHeader: Schema.optionalKey(Schema.String),
    idempotencyHeader: Schema.optionalKey(Schema.String),
    filterRules: Schema.optionalKey(Schema.Array(WebhookFilterRuleSchema)),
    payloadMap: Schema.optionalKey(Schema.Array(WebhookPayloadMapEntrySchema)),
  }),
  output: Schema.Struct({ trigger: WebhookTriggerViewSchema, signingSecretOnce: Schema.String }),
  effects: WRITE,
});

export const ingestWebhook = contract({
  id: "webhooks.ingest",
  summary: "Accept a signed delivery: verify its signature, skip duplicates and filtered events, enqueue a run.",
  details: "A body counts once. To send the same one again, sign `<delivery id>.<body>`.",
  auth: "signed-webhook",
  http: {
    method: "POST",
    path: "/v1/webhooks/:triggerId/ingest",
    rawBodyField: "rawBody",
    headersField: "headers",
    status: (result: { readonly status: WebhookDeliveryStatus }) => DELIVERY_HTTP_STATUS[result.status],
    otherStatuses: { 201: "A run was queued", 401: "The signature does not match", 409: "The trigger is turned off" },
  },
  input: Schema.Struct({
    ...TriggerIdInput.fields,
    rawBody: Schema.String,
    headers: Schema.Record(Schema.String, Schema.String),
  }),
  /** `ok` is absent when the delivery was refused. */
  output: Schema.Struct({ ok: Schema.optionalKey(Schema.Literal(true)), ...WebhookDeliveryOutcomeSchema.fields }),
  effects: SPENDS,
});

export const testWebhook = contract({
  id: "webhooks.test",
  summary: "Send a trigger a delivery of your own, to check its filters and mapping.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/webhooks/:triggerId/test", rawBodyField: "rawBody" },
  input: Schema.Struct({ ...TriggerIdInput.fields, rawBody: Schema.String }),
  output: Schema.Struct({ ok: Schema.Literal(true), ...WebhookDeliveryOutcomeSchema.fields }),
  effects: SPENDS,
});

export const listWebhookDeliveries = contract({
  id: "webhooks.listDeliveries",
  summary: "List a trigger's recent deliveries and what became of each.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/webhooks/:triggerId/deliveries" },
  input: TriggerIdInput,
  output: Schema.Struct({ deliveries: Schema.Array(WebhookDeliverySchema) }),
});

export const updateWebhook = contract({
  id: "webhooks.update",
  summary: "Rename a trigger, pause or resume it, or change its queue, arm or filters.",
  auth: "tailscale-operator",
  http: { method: "PUT", path: "/v1/webhooks/:triggerId" },
  input: Schema.Struct({
    ...TriggerIdInput.fields,
    name: Schema.optionalKey(Schema.String),
    enabled: Schema.optionalKey(Schema.Boolean),
    queueId: Schema.optionalKey(Schema.String),
    armId: Schema.optionalKey(Schema.String),
    filterRules: Schema.optionalKey(Schema.Array(WebhookFilterRuleSchema)),
  }),
  output: Schema.Struct({ trigger: WebhookTriggerViewSchema }),
  effects: WRITE_IDEMPOTENT,
});

export const deleteWebhook = contract({
  id: "webhooks.delete",
  summary: "Delete a webhook trigger and its delivery log. Runs it already created are kept.",
  auth: "tailscale-operator",
  http: { method: "DELETE", path: "/v1/webhooks/:triggerId" },
  input: TriggerIdInput,
  output: Schema.Struct({ ok: Schema.Literal(true) }),
  effects: DELETE,
});

export const contracts = [listWebhooks, createWebhook, ingestWebhook, testWebhook, listWebhookDeliveries, updateWebhook, deleteWebhook] as const;
