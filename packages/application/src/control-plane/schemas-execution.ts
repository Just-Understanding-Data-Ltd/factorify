import { type AttachmentRef, AttachmentRefSchema, FactoryRunRowSchema } from "@domains/factory-runs/api";
import { AgentProtocolSchema } from "@domains/agents/api";
import { Schema } from "effect";

export { AgentProtocolSchema, AttachmentRefSchema, type AttachmentRef };

/** A run as it is sent. A control plane of an older version leaves out what is optional here. */
export const RunFields = {
  ...FactoryRunRowSchema.fields,
  required_capabilities: Schema.optionalKey(FactoryRunRowSchema.fields.required_capabilities),
  arm_reward: Schema.optionalKey(FactoryRunRowSchema.fields.arm_reward),
  history_pruned_at: Schema.optionalKey(FactoryRunRowSchema.fields.history_pruned_at),
};

export const QueueCreateInputSchema = Schema.Struct({
  id: Schema.String,
  kind: Schema.optional(Schema.Literals(["intake", "resource"])),
  maxConcurrency: Schema.optional(Schema.Finite),
  spendCapMillicents: Schema.optional(Schema.NullOr(Schema.Finite)),
});

export const RunResumeInputSchema = Schema.Struct({
  /** The step to go back to. Without one the run carries on where it failed. */
  fromStage: Schema.optional(Schema.String),
  invalidateDownstream: Schema.optional(Schema.Boolean),
  note: Schema.optional(Schema.String),
  mode: Schema.optional(Schema.Literals(["resume", "fork"])),
  prompt: Schema.optional(Schema.String),
  attachmentIds: Schema.optional(Schema.Array(Schema.String)),
  sessionId: Schema.optional(Schema.String),
  forkFromTurn: Schema.optional(Schema.Finite),
  protocol: Schema.optional(AgentProtocolSchema),
  providerId: Schema.optional(Schema.String),
});
export type RunResumeInput = typeof RunResumeInputSchema.Type;

/** Cancelling or terminating a run: who asks (recorded in the run event and the audit log) and why. */
export const RunControlInputSchema = Schema.Struct({
  actor: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
});

export const NewArmRoleSchema = Schema.Literals(["explore", "baseline", "gepa", "mipro", "custom"]);
export const NewArmStatusSchema = Schema.Literals(["active", "candidate"]);

export const BanditArmCreateInputSchema = Schema.Struct({
  factoryId: Schema.String,
  slug: Schema.String,
  role: Schema.optional(NewArmRoleSchema),
  status: Schema.optional(NewArmStatusSchema),
  /** The arm it was made from. */
  parentArmId: Schema.optional(Schema.String),
  optimizer: Schema.optional(Schema.String),
  configJson: Schema.String,
});
