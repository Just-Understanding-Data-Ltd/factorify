import { Schema } from "effect";
import { defineListQuery, Filter } from "@tx-agent-kit/query";
import { AppHttpErrors } from "@tx-agent-kit/runtime/errors";

export const FactoriesSchema = Schema.Struct({
  id: Schema.String,
  tenantId: Schema.String,
  createdAt: Schema.Int,
  slug: Schema.String,
  name: Schema.String,
  version: Schema.String,
  outputType: Schema.String,
  status: Schema.String,
  stagesJson: Schema.String,
  armSpaceJson: Schema.String,
  banditPolicyJson: Schema.String,
  defaultRubricIdsJson: Schema.String,
});
export type FactoriesRecord = typeof FactoriesSchema.Type;
export const FactoriesRow = FactoriesSchema;

export const CreateFactories = Schema.Struct({
  slug: Schema.String,
  name: Schema.String,
  version: Schema.String,
  outputType: Schema.String,
  status: Schema.String,
  stagesJson: Schema.String,
  armSpaceJson: Schema.String,
  banditPolicyJson: Schema.String,
  defaultRubricIdsJson: Schema.String,
});

export const UpdateFactories = Schema.Struct({
  slug: Schema.optional(CreateFactories.fields.slug),
  name: Schema.optional(CreateFactories.fields.name),
  version: Schema.optional(CreateFactories.fields.version),
  outputType: Schema.optional(CreateFactories.fields.outputType),
  status: Schema.optional(CreateFactories.fields.status),
  stagesJson: Schema.optional(CreateFactories.fields.stagesJson),
  armSpaceJson: Schema.optional(CreateFactories.fields.armSpaceJson),
  banditPolicyJson: Schema.optional(CreateFactories.fields.banditPolicyJson),
  defaultRubricIdsJson: Schema.optional(CreateFactories.fields.defaultRubricIdsJson),
}).pipe(Schema.check(Schema.isMinProperties(1)));

export const FactoriesListQuery = defineListQuery({
  name: "factories.factories",
  defaultSort: { field: "createdAt", order: "desc" },
  sortable: ["createdAt", "id"],
  filters: {
    slug: Filter.text(),
    name: Filter.text(),
    version: Filter.text(),
    outputType: Filter.text(),
    status: Filter.text(),
    stagesJson: Filter.text(),
    armSpaceJson: Filter.text(),
    banditPolicyJson: Filter.text(),
    defaultRubricIdsJson: Filter.text(),
  },
});

export const FactoriesPageSchema = FactoriesListQuery.PageSchema(
  FactoriesSchema,
);

export const FactoriesErrors = AppHttpErrors;

export * from "./workflow-view";
export * from "./webhook-trigger-schema";

export * from "./stage-plan";
