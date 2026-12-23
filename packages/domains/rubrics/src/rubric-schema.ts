import { Schema } from "effect";

/** What a factory's work is judged by. */
export const RubricSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  version: Schema.String,
  /** The score from which a result passes, from 0 to 100. */
  pass_threshold: Schema.Finite,
  criteria_json: Schema.String,
  updated_at: Schema.String,
});
