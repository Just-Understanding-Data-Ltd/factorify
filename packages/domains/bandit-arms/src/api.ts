import { Schema } from "effect";
import { defineListQuery, Filter } from "@tx-agent-kit/query";
import { AppHttpErrors } from "@tx-agent-kit/runtime/errors";

export const BanditArmsSchema = Schema.Struct({
  id: Schema.String,
  tenantId: Schema.String,
  createdAt: Schema.Int,
  factoryId: Schema.String,
  slug: Schema.String,
  name: Schema.String,
  status: Schema.String,
  armVectorJson: Schema.String,
  trials: Schema.Int,
  successes: Schema.Int,
  rewardSumMilli: Schema.Int,
  rewardSqSumMilli: Schema.Int,
  totalCostMillicents: Schema.Int,
  externalMetricsJson: Schema.String,
});
export type BanditArmsRecord = typeof BanditArmsSchema.Type;
export const BanditArmsRow = BanditArmsSchema;

export const CreateBanditArms = Schema.Struct({
  factoryId: Schema.String,
  slug: Schema.String,
  name: Schema.String,
  status: Schema.String,
  armVectorJson: Schema.String,
  trials: Schema.Int,
  successes: Schema.Int,
  rewardSumMilli: Schema.Int,
  rewardSqSumMilli: Schema.Int,
  totalCostMillicents: Schema.Int,
  externalMetricsJson: Schema.String,
});

export const UpdateBanditArms = Schema.Struct({
  factoryId: Schema.optional(CreateBanditArms.fields.factoryId),
  slug: Schema.optional(CreateBanditArms.fields.slug),
  name: Schema.optional(CreateBanditArms.fields.name),
  status: Schema.optional(CreateBanditArms.fields.status),
  armVectorJson: Schema.optional(CreateBanditArms.fields.armVectorJson),
  trials: Schema.optional(CreateBanditArms.fields.trials),
  successes: Schema.optional(CreateBanditArms.fields.successes),
  rewardSumMilli: Schema.optional(CreateBanditArms.fields.rewardSumMilli),
  rewardSqSumMilli: Schema.optional(CreateBanditArms.fields.rewardSqSumMilli),
  totalCostMillicents: Schema.optional(CreateBanditArms.fields.totalCostMillicents),
  externalMetricsJson: Schema.optional(CreateBanditArms.fields.externalMetricsJson),
}).pipe(Schema.check(Schema.isMinProperties(1)));

export const BanditArmsListQuery = defineListQuery({
  name: "bandit-arms.bandit_arms",
  defaultSort: { field: "createdAt", order: "desc" },
  sortable: ["createdAt", "id"],
  filters: {
    factoryId: Filter.text(),
    slug: Filter.text(),
    name: Filter.text(),
    status: Filter.text(),
    armVectorJson: Filter.text(),
    trials: Filter.number(),
    successes: Filter.number(),
    rewardSumMilli: Filter.number(),
    rewardSqSumMilli: Filter.number(),
    totalCostMillicents: Filter.number(),
    externalMetricsJson: Filter.text(),
  },
});

export const BanditArmsPageSchema = BanditArmsListQuery.PageSchema(
  BanditArmsSchema,
);

export const BanditArmsErrors = AppHttpErrors;
