/** What a benchmark replay answers: effect only, so clients can read it. */
import { Schema } from "effect";

export const BenchmarkCellResult = Schema.Struct({
  caseId: Schema.String,
  caseTitle: Schema.String,
  armId: Schema.String,
  armSlug: Schema.String,
  rubricScore: Schema.Number,
  passed: Schema.Boolean,
  costMillicents: Schema.Number,
  durationMs: Schema.Number,
  notes: Schema.optionalKey(Schema.String),
});
export type BenchmarkCellResult = typeof BenchmarkCellResult.Type;

export const BenchmarkArmSummary = Schema.Struct({
  armId: Schema.String,
  armSlug: Schema.String,
  caseCount: Schema.Number,
  avgScore: Schema.Number,
  deltaVsBaseline: Schema.Number,
  passRate: Schema.Number,
  totalCostMillicents: Schema.Number,
  avgDurationMs: Schema.Number,
  isBaseline: Schema.Boolean,
  isWinner: Schema.Boolean,
});
export type BenchmarkArmSummary = typeof BenchmarkArmSummary.Type;

/** The result of one replay, stored as JSON in benchmark_runs.results_json. */
export const BenchmarkComparisonMatrix = Schema.Struct({
  baselineArmId: Schema.NullOr(Schema.String),
  winnerArmId: Schema.NullOr(Schema.String),
  armSummaries: Schema.Array(BenchmarkArmSummary),
  cells: Schema.Array(BenchmarkCellResult),
});
export type BenchmarkComparisonMatrix = typeof BenchmarkComparisonMatrix.Type;
