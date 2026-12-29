/** What a person gives to create or change what starts runs by itself: a schedule or a webhook trigger. */
import { Schema } from "effect";
import { RunPayloadJsonSchema, RunPrioritySchema } from "@domains/factory-runs/api";
import { WORKSPACE_ID_HAS, WorkspaceIdSchema } from "@factorify/sdk/protocol";
import { WebhookFilterRuleSchema, WebhookPayloadMapEntrySchema } from "./webhook-trigger-schema";

/** The workspace that the runs it starts belong to. */
const StartsIn = Schema.optionalKey(WorkspaceIdSchema).annotate({
  description: `The workspace that its runs belong to: a name of your own for a tenant, a team or a project, of ${WORKSPACE_ID_HAS}. Left out, they belong to none.`,
});
/** The same when it is changed: null takes the workspace away, so that its runs belong to none from then on. */
const StartsInFromNowOn = Schema.optionalKey(Schema.NullOr(WorkspaceIdSchema)).annotate({
  description: "The workspace that its runs belong to from now on. Null for none. The runs it has started keep theirs.",
});

/** The most runs that a schedule starts each time. */
export const MAX_BATCH_SIZE = 50;

/** What a schedule may leave out, whether it is created or changed. */
const ScheduleOptions = {
  timezone: Schema.optional(Schema.String),
  status: Schema.optional(Schema.Literals(["active", "paused"])),
  overlapPolicy: Schema.optional(Schema.Literals(["skip", "allow", "buffer_one", "cancel_other"])),
  batchSize: Schema.optional(
    Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: MAX_BATCH_SIZE }, { message: `Expected a whole number from 1 to ${MAX_BATCH_SIZE}` }))).annotate({
      description: "How many runs it starts each time",
    }),
  ),
  priority: Schema.optional(RunPrioritySchema),
  payloadJson: Schema.optional(RunPayloadJsonSchema),
};

export const ScheduleCreateInputSchema = Schema.Struct({
  id: Schema.optional(Schema.String),
  name: Schema.String,
  factoryId: Schema.String,
  queueId: Schema.optional(Schema.String),
  armId: Schema.optional(Schema.String),
  cronExpr: Schema.String,
  workspaceId: StartsIn,
  ...ScheduleOptions,
});
export type CreateScheduleInput = typeof ScheduleCreateInputSchema.Type;

/** An absent field keeps its value. */
export const ScheduleUpdateInputSchema = Schema.Struct({
  name: Schema.optional(Schema.String),
  factoryId: Schema.optional(Schema.String),
  queueId: Schema.optional(Schema.String),
  armId: Schema.optional(Schema.String),
  cronExpr: Schema.optional(Schema.String),
  workspaceId: StartsInFromNowOn,
  ...ScheduleOptions,
});
export type UpdateScheduleInput = typeof ScheduleUpdateInputSchema.Type;

export const WebhookCreateInputSchema = Schema.Struct({
  name: Schema.String,
  factoryId: Schema.String,
  queueId: Schema.optionalKey(Schema.String),
  armId: Schema.optionalKey(Schema.String),
  workspaceId: StartsIn,
  signingSecret: Schema.optionalKey(Schema.String),
  signatureHeader: Schema.optionalKey(Schema.String),
  idempotencyHeader: Schema.optionalKey(Schema.String),
  filterRules: Schema.optionalKey(Schema.Array(WebhookFilterRuleSchema)),
  payloadMap: Schema.optionalKey(Schema.Array(WebhookPayloadMapEntrySchema)),
});
export type CreateWebhookTriggerInput = typeof WebhookCreateInputSchema.Type;

/** An absent field keeps its value. */
export const WebhookUpdateInputSchema = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  enabled: Schema.optionalKey(Schema.Boolean),
  factoryId: Schema.optionalKey(Schema.String),
  queueId: Schema.optionalKey(Schema.String),
  armId: Schema.optionalKey(Schema.String),
  workspaceId: StartsInFromNowOn,
  filterRules: Schema.optionalKey(Schema.Array(WebhookFilterRuleSchema)),
  payloadMap: Schema.optionalKey(Schema.Array(WebhookPayloadMapEntrySchema)),
});
export type UpdateWebhookTriggerInput = typeof WebhookUpdateInputSchema.Type;
