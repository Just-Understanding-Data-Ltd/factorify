import { Schema } from "effect";
import { defineListQuery, Filter } from "@tx-agent-kit/query";
import { AppHttpErrors } from "@tx-agent-kit/runtime/errors";

export const AnnotationsSchema = Schema.Struct({
  id: Schema.String,
  tenantId: Schema.String,
  createdAt: Schema.Int,
  runId: Schema.String,
  rubricId: Schema.String,
  artifactSha256: Schema.String,
  verdict: Schema.String,
  annotatorEmail: Schema.String,
  criteriaOverridesJson: Schema.String,
  notes: Schema.String,
  timestampSec: Schema.Int,
});
export type AnnotationsRecord = typeof AnnotationsSchema.Type;
export const AnnotationsRow = AnnotationsSchema;

export const CreateAnnotations = Schema.Struct({
  runId: Schema.String,
  rubricId: Schema.String,
  artifactSha256: Schema.String,
  verdict: Schema.String,
  annotatorEmail: Schema.String,
  criteriaOverridesJson: Schema.String,
  notes: Schema.String,
  timestampSec: Schema.Int,
});

export const UpdateAnnotations = Schema.Struct({
  runId: Schema.optional(CreateAnnotations.fields.runId),
  rubricId: Schema.optional(CreateAnnotations.fields.rubricId),
  artifactSha256: Schema.optional(CreateAnnotations.fields.artifactSha256),
  verdict: Schema.optional(CreateAnnotations.fields.verdict),
  annotatorEmail: Schema.optional(CreateAnnotations.fields.annotatorEmail),
  criteriaOverridesJson: Schema.optional(CreateAnnotations.fields.criteriaOverridesJson),
  notes: Schema.optional(CreateAnnotations.fields.notes),
  timestampSec: Schema.optional(CreateAnnotations.fields.timestampSec),
}).pipe(Schema.check(Schema.isMinProperties(1)));

export const AnnotationsListQuery = defineListQuery({
  name: "annotations.annotations",
  defaultSort: { field: "createdAt", order: "desc" },
  sortable: ["createdAt", "id"],
  filters: {
    runId: Filter.text(),
    rubricId: Filter.text(),
    artifactSha256: Filter.text(),
    verdict: Filter.text(),
    annotatorEmail: Filter.text(),
    criteriaOverridesJson: Filter.text(),
    notes: Filter.text(),
    timestampSec: Filter.number(),
  },
});

export const AnnotationsPageSchema = AnnotationsListQuery.PageSchema(
  AnnotationsSchema,
);

export const AnnotationsErrors = AppHttpErrors;

export * from "./annotation-view";
