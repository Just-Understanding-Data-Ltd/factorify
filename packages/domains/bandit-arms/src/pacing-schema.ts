/** What pacing does, as it is told and kept. */
import { Schema } from "effect";

/** What pacing does now to the arms that use up a provider's limits. */
export const ProviderPaceSchema = Schema.Struct({
  /** The models it is about, as their agent calls them. Null for all of them, or for all that are not named beside it. */
  models: Schema.NullOr(Schema.String),
  /** How often such an arm is chosen. One that is `left_out` still is when no other arm can be. */
  effect: Schema.Literals(["more", "usual", "less", "left_out"]),
  /** When an arm that is left out can be chosen again, if its limits say. */
  until: Schema.optionalKey(Schema.String),
});
export type ProviderPace = typeof ProviderPaceSchema.Type;

/** What pacing did when it had a say in which arm a run got. */
export const ArmPacingSchema = Schema.Struct({
  /** What the draw of the chosen arm was multiplied by. */
  multiplier: Schema.Finite,
  /** The arms that were left out: of a limit that they use up, only the reserve is left. */
  leftOut: Schema.Array(Schema.String),
  /** The arm that would have been chosen without pacing, when that is another one. */
  insteadOf: Schema.optionalKey(Schema.String),
  /** Every arm would have been left out, so none was, and nothing was multiplied. */
  allAtReserve: Schema.optionalKey(Schema.Literal(true)),
});
export type ArmPacing = typeof ArmPacingSchema.Type;
