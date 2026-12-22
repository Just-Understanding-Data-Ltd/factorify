/** What a factory may opt in to: a reward made of metrics, and agents whose instructions may be improved. */
import { Schema } from "effect";

const Share = Schema.Number.pipe(Schema.check(Schema.isGreaterThan(0)));

/** The metric that is the run's own score, 0 to 100: recording it scores the run, whether or not a step did. */
export const SCORE_METRIC = "score";

/** How one metric counts: a part of `fullMarkAt`, or everything from `hitAt` on and nothing below it. */
export const RewardTermSchema = Schema.Struct({
  /** The `metricKey` it is recorded under. */
  metric: Schema.NonEmptyString,
  weight: Share,
  /** The value that earns everything; half of it earns half. 1 by default, 100 for a metric in percent. */
  fullMarkAt: Schema.optionalKey(Share),
  /** Everything from this value on, and nothing below it. Used instead of `fullMarkAt`. */
  hitAt: Schema.optionalKey(Schema.Number),
  /** Only measurements taken this many hours after the run, so that young and old runs compare. */
  afterHours: Schema.optionalKey(Schema.Struct({ from: Schema.Number, to: Schema.Number })),
}).pipe(
  Schema.check(
    Schema.makeFilter(({ metric, hitAt, fullMarkAt, afterHours }) => {
      if (metric === SCORE_METRIC) return "The run's own score counts by scoreWeight, not as a metric";
      if (hitAt !== undefined && fullMarkAt !== undefined) return `"${metric}" has both hitAt and fullMarkAt; give one`;
      if (afterHours && afterHours.from > afterHours.to) return `"${metric}" counts afterHours from ${afterHours.from} to ${afterHours.to}, which is never`;
      return undefined;
    }),
  ),
);
export type RewardTerm = typeof RewardTermSchema.Type;

/**
 * What a run that passed earns its arm, from 0 to 1: the weighted mean of its score and of the metrics it
 * has so far. A metric that has not come in yet is left out, and the reward is put right when it does.
 */
export const RewardFormulaSchema = Schema.Struct({
  /** How much the run's own score counts. 0 leaves it out. */
  scoreWeight: Schema.Number.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  metrics: Schema.Array(RewardTermSchema),
}).pipe(
  Schema.check(
    Schema.makeFilter(({ scoreWeight, metrics }) => (scoreWeight === 0 && metrics.length === 0 ? "Nothing counts: give scoreWeight or a metric a weight" : undefined)),
  ),
);
export type RewardFormula = typeof RewardFormulaSchema.Type;

export const ImproveSchema = Schema.Struct({
  /** Names of the factory's agents. */
  agents: Schema.Array(Schema.NonEmptyString),
  /** What a proposal must leave as it is, one rule each. The rubric's criteria always count among them. */
  keep: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
});
export type Improve = typeof ImproveSchema.Type;
