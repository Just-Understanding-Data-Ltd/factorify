import { Schema } from "effect";
import { ApprovalModeSchema } from "@factorify/sdk/factory-settings";

/** Who approves a factory's work. */
export const ApprovalRuleSchema = Schema.Struct({
  mode: ApprovalModeSchema,
  /** The score from which work passes by itself under `auto_approve`. Null for the pass mark of the factory's rubric. */
  minScore: Schema.NullOr(Schema.Finite),
});
export type ApprovalRule = typeof ApprovalRuleSchema.Type;

export const FactoryApprovalSchema = Schema.Struct({
  ...ApprovalRuleSchema.fields,
  /** Whether a person chose it, over what the factory's code says. */
  isChosen: Schema.Boolean,
  /** What the factory's code says. */
  byCode: ApprovalRuleSchema,
});
export type FactoryApproval = typeof FactoryApprovalSchema.Type;

/** What a factory is, as its vertical declares it, but for its agents, which are kept as JSON, and for who approves its work. */
export const FactorySchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  version: Schema.String,
  output_type: Schema.String,
  default_rubric_id: Schema.String,
  plugin_id: Schema.String,
  updated_at: Schema.String,
  /** The workflow that carries out its runs; both null for a factory whose vertical has yet to be loaded with one. */
  workflow_name: Schema.NullOr(Schema.String),
  workflow_version: Schema.NullOr(Schema.Finite),
  reward_json: Schema.NullOr(Schema.String),
  improve_json: Schema.NullOr(Schema.String),
});
