/** What came of the runs of a time, in numbers that can be added up. */
import { Number, Schema } from "effect";

export const RunOutcomesSchema = Schema.Struct({
  /** Runs that passed. One that was run again counts each time that it ended. */
  passed: Schema.Finite,
  /** Runs that failed, were turned down or ran out of time. One that somebody called off is in neither number. */
  failed: Schema.Finite,
  /** What the judge gave, for every step that it scored; null when it gave nothing. */
  scores: Schema.NullOr(Schema.Struct({ count: Schema.Finite, average: Schema.Finite, lowest: Schema.Finite, highest: Schema.Finite })),
});
export type RunOutcomes = typeof RunOutcomesSchema.Type;

/** The outcomes of several times or factories together. */
export const addOutcomes = (parts: ReadonlyArray<RunOutcomes>): RunOutcomes => {
  const scores = parts.flatMap((part) => (part.scores === null ? [] : [part.scores]));
  const count = Number.sumAll(scores.map((score) => score.count));
  return {
    passed: Number.sumAll(parts.map(({ passed }) => passed)),
    failed: Number.sumAll(parts.map(({ failed }) => failed)),
    scores:
      count === 0
        ? null
        : {
            count,
            average: Number.sumAll(scores.map((score) => score.average * score.count)) / count,
            lowest: Math.min(...scores.map(({ lowest }) => lowest)),
            highest: Math.max(...scores.map(({ highest }) => highest)),
          },
  };
};
