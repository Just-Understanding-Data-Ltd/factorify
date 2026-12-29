/** What a webhook trigger is configured with and how a delivery ends: effect only, so clients can validate trigger input. */
import { Schema } from "effect";

export const WebhookFilterRuleSchema = Schema.Struct({
  path: Schema.String,
  op: Schema.Literals(["eq", "neq", "in", "contains", "exists"]),
  value: Schema.optionalKey(
    Schema.Union([Schema.String, Schema.Finite, Schema.Boolean, Schema.Array(Schema.String)]),
  ),
});

export type WebhookFilterRule = typeof WebhookFilterRuleSchema.Type;

export const WebhookPayloadMapEntrySchema = Schema.Struct({
  targetField: Schema.String,
  sourcePath: Schema.String,
  fallback: Schema.optionalKey(Schema.Union([Schema.String, Schema.Finite, Schema.Boolean])),
});

export type WebhookPayloadMapEntry = typeof WebhookPayloadMapEntrySchema.Type;

/** Whether a call can have a header of this name (RFC 9110). */
export const isHeaderName = (name: string): boolean => /^[\w!#$%&'*+.^`|~-]+$/.test(name);

/** A trigger as operators see it: the signing secret appears only as a hint. */
export const WebhookTriggerViewSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  factoryId: Schema.String,
  queueId: Schema.String,
  armId: Schema.String,
  secretHint: Schema.String,
  signatureHeader: Schema.String,
  idempotencyHeader: Schema.String,
  filterRules: Schema.Array(WebhookFilterRuleSchema),
  payloadMap: Schema.Array(WebhookPayloadMapEntrySchema),
  enabled: Schema.Boolean,
  totalDeliveries: Schema.Finite,
  matchedDeliveries: Schema.Finite,
  lastDeliveryAt: Schema.NullOr(Schema.String),
  ingestPath: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  /** Why every delivery is refused now, when its factory is gone or cannot run. Absent from an older control plane. */
  obstacle: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** The workspace that its runs belong to; null when they belong to none. Absent from an older control plane. */
  workspaceId: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type WebhookTriggerView = typeof WebhookTriggerViewSchema.Type;

/** A delivery as it is kept: one that was refused, or seen before, leaves none. */
export const WebhookDeliverySchema = Schema.Struct({
  id: Schema.String,
  trigger_id: Schema.String,
  delivery_key: Schema.String,
  status: Schema.Literals(["enqueued", "filtered"]),
  enqueued_run_id: Schema.NullOr(Schema.String),
  detail: Schema.String,
  created_at: Schema.String,
  /** The hash of the text its signature covers, which counts once; null for an operator's test. */
  signed_sha256: Schema.NullOr(Schema.String),
});

const WebhookDeliveryStatusSchema = Schema.Literals(["enqueued", "filtered", "duplicate", "unauthorized", "disabled", "not_found"]);
export type WebhookDeliveryStatus = typeof WebhookDeliveryStatusSchema.Type;

/** What became of a delivery. */
export const WebhookDeliveryOutcomeSchema = Schema.Struct({
  status: WebhookDeliveryStatusSchema,
  runId: Schema.optionalKey(Schema.String),
  detail: Schema.String,
});
export type WebhookDeliveryOutcome = typeof WebhookDeliveryOutcomeSchema.Type;
