import { Schema } from "effect";

/** A rubric as its vertical declares it. */
export const RubricSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  version: Schema.String,
  pass_threshold: Schema.Finite,
  criteria_json: Schema.String,
  updated_at: Schema.String,
});
