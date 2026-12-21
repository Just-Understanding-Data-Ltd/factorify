import { Schema } from "effect";
import {
  BanditArmsListQuery,
  BanditArmsPageSchema,
  BanditArmsRow,
  BanditArmsService,
  CreateBanditArms,
  UpdateBanditArms,
} from "@tx-agent-kit/bandit-arms";
import { inTenant } from "../context";
import { op } from "../operation";

const Scope = Schema.Struct({ tenantId: Schema.String });
const Resource = Schema.Struct({
  tenantId: Schema.String,
  id: Schema.String,
});

export const bandit_armsOperations = [
  op(
    "bandit_arms_list",
    "bandit-arms list",
    "GET",
    "/api/organizations/:tenantId/bandit-arms",
    Schema.Struct({
      ...Scope.fields,
      ...BanditArmsListQuery.InputSchema.fields,
    }),
    BanditArmsPageSchema,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        BanditArmsService.use((s) => s.list(i)),
        BanditArmsService.Live,
      ),
    {
      effects: {
        readOnly: true,
        billable: false,
        destructive: false,
        idempotent: true,
      },
      admin: false,
      kind: "crud",
      resource: "bandit-arms",
      action: "list",
      group: "bandit_arms",
    },
  ),
  op(
    "bandit_arms_get",
    "bandit-arms get",
    "GET",
    "/api/organizations/:tenantId/bandit-arms/:id",
    Resource,
    BanditArmsRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        BanditArmsService.use((s) => s.get(i.id)),
        BanditArmsService.Live,
      ),
    {
      effects: {
        readOnly: true,
        billable: false,
        destructive: false,
        idempotent: true,
      },
      admin: false,
      kind: "crud",
      resource: "bandit-arms",
      action: "get",
      group: "bandit_arms",
    },
  ),
  op(
    "bandit_arms_create",
    "bandit-arms create",
    "POST",
    "/api/organizations/:tenantId/bandit-arms",
    Schema.Struct({ ...Scope.fields, ...CreateBanditArms.fields }),
    BanditArmsRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        BanditArmsService.use((s) => s.create({ factoryId: i.factoryId, slug: i.slug, name: i.name, status: i.status, armVectorJson: i.armVectorJson, trials: i.trials, successes: i.successes, rewardSumMilli: i.rewardSumMilli, rewardSqSumMilli: i.rewardSqSumMilli, totalCostMillicents: i.totalCostMillicents, externalMetricsJson: i.externalMetricsJson })),
        BanditArmsService.Live,
      ),
    {
      effects: {
        readOnly: false,
        billable: false,
        destructive: false,
        idempotent: false,
      },
      admin: true,
      kind: "crud",
      resource: "bandit-arms",
      action: "create",
      group: "bandit_arms",
    },
  ),
  op(
    "bandit_arms_update",
    "bandit-arms update",
    "PATCH",
    "/api/organizations/:tenantId/bandit-arms/:id",
    Schema.Struct({ ...Resource.fields, ...UpdateBanditArms.fields }),
    BanditArmsRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        BanditArmsService.use((s) => s.update(i.id, { ...(i.factoryId !== undefined ? { factoryId: i.factoryId } : {}), ...(i.slug !== undefined ? { slug: i.slug } : {}), ...(i.name !== undefined ? { name: i.name } : {}), ...(i.status !== undefined ? { status: i.status } : {}), ...(i.armVectorJson !== undefined ? { armVectorJson: i.armVectorJson } : {}), ...(i.trials !== undefined ? { trials: i.trials } : {}), ...(i.successes !== undefined ? { successes: i.successes } : {}), ...(i.rewardSumMilli !== undefined ? { rewardSumMilli: i.rewardSumMilli } : {}), ...(i.rewardSqSumMilli !== undefined ? { rewardSqSumMilli: i.rewardSqSumMilli } : {}), ...(i.totalCostMillicents !== undefined ? { totalCostMillicents: i.totalCostMillicents } : {}), ...(i.externalMetricsJson !== undefined ? { externalMetricsJson: i.externalMetricsJson } : {}) })),
        BanditArmsService.Live,
      ),
    {
      effects: {
        readOnly: false,
        billable: false,
        destructive: false,
        idempotent: false,
      },
      admin: true,
      kind: "crud",
      resource: "bandit-arms",
      action: "update",
      group: "bandit_arms",
    },
  ),
  op(
    "bandit_arms_remove",
    "bandit-arms remove",
    "DELETE",
    "/api/organizations/:tenantId/bandit-arms/:id",
    Resource,
    BanditArmsRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        BanditArmsService.use((s) => s.remove(i.id)),
        BanditArmsService.Live,
      ),
    {
      effects: {
        readOnly: false,
        billable: false,
        destructive: true,
        idempotent: true,
      },
      admin: true,
      kind: "crud",
      resource: "bandit-arms",
      action: "remove",
      group: "bandit_arms",
    },
  ),
];
export const bandit_armsResource = {
  name: "bandit-arms",
  label: "BanditArms",
  scope: "organization",
  fields: [{"name":"factoryId","type":"text"},{"name":"slug","type":"text"},{"name":"name","type":"text"},{"name":"status","type":"text"},{"name":"armVectorJson","type":"text"},{"name":"trials","type":"integer"},{"name":"successes","type":"integer"},{"name":"rewardSumMilli","type":"integer"},{"name":"rewardSqSumMilli","type":"integer"},{"name":"totalCostMillicents","type":"integer"},{"name":"externalMetricsJson","type":"text"}],
  operations: {
    list: "bandit_arms_list",
    get: "bandit_arms_get",
    create: "bandit_arms_create",
    update: "bandit_arms_update",
    remove: "bandit_arms_remove",
  },
} as const;
