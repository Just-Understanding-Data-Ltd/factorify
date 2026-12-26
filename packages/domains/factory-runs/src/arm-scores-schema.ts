/** How two arms did on the items that both have made. */
import { Schema } from "effect";

export const ArmScoresSchema = Schema.Struct({
  factoryId: Schema.String,
  /** The arm that scored higher more often. */
  one: Schema.String,
  other: Schema.String,
  /** How many items both have made. */
  items: Schema.Int,
  oneBetter: Schema.Int,
  otherBetter: Schema.Int,
  same: Schema.Int,
  /** By how much `one` scored higher, over all these items. Below 0 when it won more often, but lost by more. */
  meanDifference: Schema.Finite,
  /** How likely chance alone is to have one of the two win at least this often: 1 when nothing sets them apart. */
  chance: Schema.Finite,
});
export type ArmScores = typeof ArmScoresSchema.Type;
