/** What a benchmark answers: effect only, so clients can read it. */
import { Schema } from "effect";

export const BenchmarkCellResult = Schema.Struct({
  caseId: Schema.String,
  caseTitle: Schema.String,
  armId: Schema.String,
  armSlug: Schema.String,
  rubricScore: Schema.Finite,
  passed: Schema.Boolean,
  notes: Schema.optionalKey(Schema.String),
});
export type BenchmarkCellResult = typeof BenchmarkCellResult.Type;

export const BenchmarkArmSummary = Schema.Struct({
  armId: Schema.String,
  armSlug: Schema.String,
  caseCount: Schema.Finite,
  avgScore: Schema.Finite,
  deltaVsBaseline: Schema.Finite,
  passRate: Schema.Finite,
  isBaseline: Schema.Boolean,
  isWinner: Schema.Boolean,
});
export type BenchmarkArmSummary = typeof BenchmarkArmSummary.Type;

/** One comparison, stored as JSON in benchmark_runs.results_json. */
export const BenchmarkComparisonMatrix = Schema.Struct({
  /** The arm that the others are compared with. */
  baselineArmId: Schema.NullOr(Schema.String),
  /** The baseline of the suite, when it was not among the arms compared and the first of them took its place. */
  missingBaselineArmId: Schema.optionalKey(Schema.String),
  winnerArmId: Schema.NullOr(Schema.String),
  armSummaries: Schema.Array(BenchmarkArmSummary),
  /**
   * The slugs of arms that were asked for and have no past results, so no score. Stored comparisons without
   * this list came from a method that made up part of each score.
   */
  untriedArms: Schema.optionalKey(Schema.Array(Schema.String)),
  cells: Schema.Array(BenchmarkCellResult),
}).annotate({ identifier: "BenchmarkComparison" });
export type BenchmarkComparisonMatrix = typeof BenchmarkComparisonMatrix.Type;

export const BenchmarkSuite = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  factory_id: Schema.String,
  description: Schema.String,
  /** The arm that the others are compared with; null for the first of them. */
  baseline_arm_id: Schema.NullOr(Schema.String),
  created_at: Schema.String,
  updated_at: Schema.String,
}).annotate({ identifier: "BenchmarkSuite" });
export type BenchmarkSuite = typeof BenchmarkSuite.Type;

export const BenchmarkSuiteSummary = Schema.Struct({
  ...BenchmarkSuite.fields,
  caseCount: Schema.Finite,
  runCount: Schema.Finite,
  lastWinnerArmId: Schema.NullOr(Schema.String),
});
export type BenchmarkSuiteSummary = typeof BenchmarkSuiteSummary.Type;

/** A past run as it was when it was added to a suite. */
export const BenchmarkCase = Schema.Struct({
  id: Schema.String,
  suite_id: Schema.String,
  source_run_id: Schema.String,
  title: Schema.String,
  input_payload_json: Schema.String,
  input_sha256: Schema.String,
  expected_verdict: Schema.NullOr(Schema.String),
  baseline_score: Schema.NullOr(Schema.Finite),
  created_at: Schema.String,
}).annotate({ identifier: "BenchmarkCase" });
export type BenchmarkCase = typeof BenchmarkCase.Type;

export const BenchmarkSuiteDetail = Schema.Struct({
  suite: BenchmarkSuite,
  cases: Schema.Array(BenchmarkCase),
  /** The latest comparisons, newest first. */
  runs: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      status: Schema.String,
      armIds: Schema.Array(Schema.String),
      winnerArmId: Schema.NullOr(Schema.String),
      startedAt: Schema.String,
      completedAt: Schema.String,
      matrix: BenchmarkComparisonMatrix,
    }),
  ),
});
export type BenchmarkSuiteDetail = typeof BenchmarkSuiteDetail.Type;

export const AddedBenchmarkCase = Schema.Struct({
  suite: BenchmarkSuite,
  addedCase: BenchmarkCase,
  /** False when the run was a case of the suite already. */
  createdNew: Schema.Boolean,
});
export type AddedBenchmarkCase = typeof AddedBenchmarkCase.Type;
