import { Schema } from "effect";
import { defineListQuery, Filter } from "@tx-agent-kit/query";
import { AppHttpErrors } from "@tx-agent-kit/runtime/errors";

export const EvalResultsSchema = Schema.Struct({
  id: Schema.String,
  tenantId: Schema.String,
  createdAt: Schema.Int,
  runId: Schema.String,
  rubricId: Schema.String,
  rubricVersion: Schema.String,
  stageId: Schema.String,
  artifactSha256: Schema.String,
  judgeModel: Schema.String,
  overallScore: Schema.Int,
  passed: Schema.Boolean,
  blockerCount: Schema.Int,
  criteriaScoresJson: Schema.String,
});
export type EvalResultsRecord = typeof EvalResultsSchema.Type;
export const EvalResultsRow = EvalResultsSchema;

export const CreateEvalResults = Schema.Struct({
  runId: Schema.String,
  rubricId: Schema.String,
  rubricVersion: Schema.String,
  stageId: Schema.String,
  artifactSha256: Schema.String,
  judgeModel: Schema.String,
  overallScore: Schema.Int,
  passed: Schema.Boolean,
  blockerCount: Schema.Int,
  criteriaScoresJson: Schema.String,
});

export const UpdateEvalResults = Schema.Struct({
  runId: Schema.optional(CreateEvalResults.fields.runId),
  rubricId: Schema.optional(CreateEvalResults.fields.rubricId),
  rubricVersion: Schema.optional(CreateEvalResults.fields.rubricVersion),
  stageId: Schema.optional(CreateEvalResults.fields.stageId),
  artifactSha256: Schema.optional(CreateEvalResults.fields.artifactSha256),
  judgeModel: Schema.optional(CreateEvalResults.fields.judgeModel),
  overallScore: Schema.optional(CreateEvalResults.fields.overallScore),
  passed: Schema.optional(CreateEvalResults.fields.passed),
  blockerCount: Schema.optional(CreateEvalResults.fields.blockerCount),
  criteriaScoresJson: Schema.optional(CreateEvalResults.fields.criteriaScoresJson),
}).pipe(Schema.check(Schema.isMinProperties(1)));

export const EvalResultsListQuery = defineListQuery({
  name: "eval-results.eval_results",
  defaultSort: { field: "createdAt", order: "desc" },
  sortable: ["createdAt", "id"],
  filters: {
    runId: Filter.text(),
    rubricId: Filter.text(),
    rubricVersion: Filter.text(),
    stageId: Filter.text(),
    artifactSha256: Filter.text(),
    judgeModel: Filter.text(),
    overallScore: Filter.number(),
    passed: Filter.boolean(),
    blockerCount: Filter.number(),
    criteriaScoresJson: Filter.text(),
  },
});

export const EvalResultsPageSchema = EvalResultsListQuery.PageSchema(
  EvalResultsSchema,
);

export const EvalResultsErrors = AppHttpErrors;
