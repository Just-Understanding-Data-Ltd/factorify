/** What a webhook trigger is configured with and how a delivery ends: effect only, so clients can validate trigger input. */
import { Schema } from "effect";

export const WebhookFilterRuleSchema = Schema.Struct({
  path: Schema.String,
  op: Schema.Literals(["eq", "neq", "in", "contains", "exists"]),
  value: Schema.optionalKey(
    Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Array(Schema.String)]),
  ),
});

export type WebhookFilterRule = typeof WebhookFilterRuleSchema.Type;

export const WebhookPayloadMapEntrySchema = Schema.Struct({
  targetField: Schema.String,
  sourcePath: Schema.String,
  fallback: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number, Schema.Boolean])),
});

export type WebhookPayloadMapEntry = typeof WebhookPayloadMapEntrySchema.Type;

export type WebhookDeliveryStatus = "enqueued" | "filtered" | "duplicate" | "unauthorized" | "disabled" | "not_found";
