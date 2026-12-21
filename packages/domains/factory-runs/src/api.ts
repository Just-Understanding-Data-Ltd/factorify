import { Schema } from "effect";
import { defineListQuery, Filter } from "@tx-agent-kit/query";
import { AppHttpErrors } from "@tx-agent-kit/runtime/errors";

export const FactoryRunsSchema = Schema.Struct({
  id: Schema.String,
  tenantId: Schema.String,
  createdAt: Schema.Int,
  slug: Schema.String,
  factoryId: Schema.String,
  queueId: Schema.String,
  armId: Schema.String,
  status: Schema.String,
  currentStage: Schema.String,
  outputType: Schema.String,
  artifactUri: Schema.String,
  artifactSha256: Schema.String,
  manifestJson: Schema.String,
  stageStateJson: Schema.String,
  score0to100: Schema.Int,
  costMillicents: Schema.Int,
  durationMs: Schema.Int,
  errorMessage: Schema.String,
});
export type FactoryRunsRecord = typeof FactoryRunsSchema.Type;
export const FactoryRunsRow = FactoryRunsSchema;

export const CreateFactoryRuns = Schema.Struct({
  slug: Schema.String,
  factoryId: Schema.String,
  queueId: Schema.String,
  armId: Schema.String,
  status: Schema.String,
  currentStage: Schema.String,
  outputType: Schema.String,
  artifactUri: Schema.String,
  artifactSha256: Schema.String,
  manifestJson: Schema.String,
  stageStateJson: Schema.String,
  score0to100: Schema.Int,
  costMillicents: Schema.Int,
  durationMs: Schema.Int,
  errorMessage: Schema.String,
});

export const UpdateFactoryRuns = Schema.Struct({
  slug: Schema.optional(CreateFactoryRuns.fields.slug),
  factoryId: Schema.optional(CreateFactoryRuns.fields.factoryId),
  queueId: Schema.optional(CreateFactoryRuns.fields.queueId),
  armId: Schema.optional(CreateFactoryRuns.fields.armId),
  status: Schema.optional(CreateFactoryRuns.fields.status),
  currentStage: Schema.optional(CreateFactoryRuns.fields.currentStage),
  outputType: Schema.optional(CreateFactoryRuns.fields.outputType),
  artifactUri: Schema.optional(CreateFactoryRuns.fields.artifactUri),
  artifactSha256: Schema.optional(CreateFactoryRuns.fields.artifactSha256),
  manifestJson: Schema.optional(CreateFactoryRuns.fields.manifestJson),
  stageStateJson: Schema.optional(CreateFactoryRuns.fields.stageStateJson),
  score0to100: Schema.optional(CreateFactoryRuns.fields.score0to100),
  costMillicents: Schema.optional(CreateFactoryRuns.fields.costMillicents),
  durationMs: Schema.optional(CreateFactoryRuns.fields.durationMs),
  errorMessage: Schema.optional(CreateFactoryRuns.fields.errorMessage),
}).pipe(Schema.check(Schema.isMinProperties(1)));

export const FactoryRunsListQuery = defineListQuery({
  name: "factory-runs.factory_runs",
  defaultSort: { field: "createdAt", order: "desc" },
  sortable: ["createdAt", "id"],
  filters: {
    slug: Filter.text(),
    factoryId: Filter.text(),
    queueId: Filter.text(),
    armId: Filter.text(),
    status: Filter.text(),
    currentStage: Filter.text(),
    outputType: Filter.text(),
    artifactUri: Filter.text(),
    artifactSha256: Filter.text(),
    manifestJson: Filter.text(),
    stageStateJson: Filter.text(),
    score0to100: Filter.number(),
    costMillicents: Filter.number(),
    durationMs: Filter.number(),
    errorMessage: Filter.text(),
  },
});

export const FactoryRunsPageSchema = FactoryRunsListQuery.PageSchema(
  FactoryRunsSchema,
);

export const FactoryRunsErrors = AppHttpErrors;

export * from "./instrumentation-schema";
