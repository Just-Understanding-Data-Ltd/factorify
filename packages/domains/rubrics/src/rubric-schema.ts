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

/** One thing that work is judged by. */
export const CriterionSchema = Schema.Struct({
  id: Schema.optionalKey(Schema.String).annotate({ description: "What a judge gives its result under. Absent from a rubric of plain sentences, which no judge goes by." }),
  label: Schema.String.annotate({ description: "What must be true of the work." }),
  weight: Schema.optionalKey(Schema.Finite).annotate({ description: "How much its score counts beside the others." }),
  blocker: Schema.optionalKey(Schema.Boolean).annotate({ description: "Whether failing it fails the work, whatever the score." }),
});
