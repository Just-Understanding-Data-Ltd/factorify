import { Schema } from "effect";
import { defineListQuery, Filter } from "@tx-agent-kit/query";
import { AppHttpErrors } from "@tx-agent-kit/runtime/errors";

export const RubricsSchema = Schema.Struct({
  id: Schema.String,
  tenantId: Schema.String,
  createdAt: Schema.Int,
  slug: Schema.String,
  name: Schema.String,
  version: Schema.String,
  sha256: Schema.String,
  appliesToOutputTypesJson: Schema.String,
  passThreshold: Schema.Int,
  samples: Schema.Int,
  criteriaJson: Schema.String,
});
export type RubricsRecord = typeof RubricsSchema.Type;
export const RubricsRow = RubricsSchema;

export const CreateRubrics = Schema.Struct({
  slug: Schema.String,
  name: Schema.String,
  version: Schema.String,
  sha256: Schema.String,
  appliesToOutputTypesJson: Schema.String,
  passThreshold: Schema.Int,
  samples: Schema.Int,
  criteriaJson: Schema.String,
});

export const UpdateRubrics = Schema.Struct({
  slug: Schema.optional(CreateRubrics.fields.slug),
  name: Schema.optional(CreateRubrics.fields.name),
  version: Schema.optional(CreateRubrics.fields.version),
  sha256: Schema.optional(CreateRubrics.fields.sha256),
  appliesToOutputTypesJson: Schema.optional(CreateRubrics.fields.appliesToOutputTypesJson),
  passThreshold: Schema.optional(CreateRubrics.fields.passThreshold),
  samples: Schema.optional(CreateRubrics.fields.samples),
  criteriaJson: Schema.optional(CreateRubrics.fields.criteriaJson),
}).pipe(Schema.check(Schema.isMinProperties(1)));

export const RubricsListQuery = defineListQuery({
  name: "rubrics.rubrics",
  defaultSort: { field: "createdAt", order: "desc" },
  sortable: ["createdAt", "id"],
  filters: {
    slug: Filter.text(),
    name: Filter.text(),
    version: Filter.text(),
    sha256: Filter.text(),
    appliesToOutputTypesJson: Filter.text(),
    passThreshold: Filter.number(),
    samples: Filter.number(),
    criteriaJson: Filter.text(),
  },
});

export const RubricsPageSchema = RubricsListQuery.PageSchema(
  RubricsSchema,
);

export const RubricsErrors = AppHttpErrors;
