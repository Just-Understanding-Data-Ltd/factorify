import { Schema } from "effect";
import { defineListQuery, Filter } from "@tx-agent-kit/query";
import { AppHttpErrors } from "@tx-agent-kit/runtime/errors";

export const SpendSchema = Schema.Struct({
  id: Schema.String,
  tenantId: Schema.String,
  createdAt: Schema.Int,
  runId: Schema.String,
  queueId: Schema.String,
  factoryId: Schema.String,
  stageId: Schema.String,
  armId: Schema.String,
  providerId: Schema.String,
  costKind: Schema.String,
  model: Schema.String,
  units: Schema.Int,
  unit: Schema.String,
  costMillicents: Schema.Int,
  cached: Schema.Boolean,
  note: Schema.String,
});
export type SpendRecord = typeof SpendSchema.Type;
export const SpendRow = SpendSchema;

export const CreateSpend = Schema.Struct({
  runId: Schema.String,
  queueId: Schema.String,
  factoryId: Schema.String,
  stageId: Schema.String,
  armId: Schema.String,
  providerId: Schema.String,
  costKind: Schema.String,
  model: Schema.String,
  units: Schema.Int,
  unit: Schema.String,
  costMillicents: Schema.Int,
  cached: Schema.Boolean,
  note: Schema.String,
});

export const UpdateSpend = Schema.Struct({
  runId: Schema.optional(CreateSpend.fields.runId),
  queueId: Schema.optional(CreateSpend.fields.queueId),
  factoryId: Schema.optional(CreateSpend.fields.factoryId),
  stageId: Schema.optional(CreateSpend.fields.stageId),
  armId: Schema.optional(CreateSpend.fields.armId),
  providerId: Schema.optional(CreateSpend.fields.providerId),
  costKind: Schema.optional(CreateSpend.fields.costKind),
  model: Schema.optional(CreateSpend.fields.model),
  units: Schema.optional(CreateSpend.fields.units),
  unit: Schema.optional(CreateSpend.fields.unit),
  costMillicents: Schema.optional(CreateSpend.fields.costMillicents),
  cached: Schema.optional(CreateSpend.fields.cached),
  note: Schema.optional(CreateSpend.fields.note),
}).pipe(Schema.check(Schema.isMinProperties(1)));

export const SpendListQuery = defineListQuery({
  name: "spend.spend",
  defaultSort: { field: "createdAt", order: "desc" },
  sortable: ["createdAt", "id"],
  filters: {
    runId: Filter.text(),
    queueId: Filter.text(),
    factoryId: Filter.text(),
    stageId: Filter.text(),
    armId: Filter.text(),
    providerId: Filter.text(),
    costKind: Filter.text(),
    model: Filter.text(),
    units: Filter.number(),
    unit: Filter.text(),
    costMillicents: Filter.number(),
    cached: Filter.boolean(),
    note: Filter.text(),
  },
});

export const SpendPageSchema = SpendListQuery.PageSchema(
  SpendSchema,
);

export const SpendErrors = AppHttpErrors;
