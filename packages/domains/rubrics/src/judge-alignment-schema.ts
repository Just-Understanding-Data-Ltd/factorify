import { Schema } from "effect";

/** How often the judge and people agree about the same runs. The rates go from 0 to 1. */
export const JudgeAlignmentSchema = Schema.Struct({
  totalPairs: Schema.Finite,
  agreementRate: Schema.Finite,
  /** Of the runs that a person called bad, those that the judge passed. */
  falsePositiveRate: Schema.Finite,
  /** Of the runs that a person called good, those that the judge failed. */
  falseNegativeRate: Schema.Finite,
  /** The agreement that chance does not explain: 1 is all of it, 0 none. */
  cohensKappa: Schema.Finite,
});
export type JudgeAlignment = typeof JudgeAlignmentSchema.Type;
