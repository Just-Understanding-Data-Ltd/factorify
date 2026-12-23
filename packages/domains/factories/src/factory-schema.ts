import { Schema } from "effect";

/** What a factory is, as its vertical declares it, but for its agents, which are kept as JSON. */
export const FactorySchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  version: Schema.String,
  output_type: Schema.String,
  default_rubric_id: Schema.String,
  approval_mode: Schema.String,
  auto_approve_min_score: Schema.NullOr(Schema.Finite),
  plugin_id: Schema.String,
  updated_at: Schema.String,
  /** The workflow that carries out its runs; both null for a factory whose vertical has yet to be loaded with one. */
  workflow_name: Schema.NullOr(Schema.String),
  workflow_version: Schema.NullOr(Schema.Finite),
  reward_json: Schema.NullOr(Schema.String),
  improve_json: Schema.NullOr(Schema.String),
});
