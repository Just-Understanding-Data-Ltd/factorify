import { Schema } from "effect";
import {
  SpendListQuery,
  SpendPageSchema,
  SpendRow,
  SpendService,
  CreateSpend,
  UpdateSpend,
} from "@tx-agent-kit/spend";
import { inTenant } from "../context";
import { op } from "../operation";

const Scope = Schema.Struct({ tenantId: Schema.String });
const Resource = Schema.Struct({
  tenantId: Schema.String,
  id: Schema.String,
});

export const spendOperations = [
  op(
    "spend_list",
    "spend list",
    "GET",
    "/api/organizations/:tenantId/spend",
    Schema.Struct({
      ...Scope.fields,
      ...SpendListQuery.InputSchema.fields,
    }),
    SpendPageSchema,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        SpendService.use((s) => s.list(i)),
        SpendService.Live,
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
      resource: "spend",
      action: "list",
      group: "spend",
    },
  ),
  op(
    "spend_get",
    "spend get",
    "GET",
    "/api/organizations/:tenantId/spend/:id",
    Resource,
    SpendRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        SpendService.use((s) => s.get(i.id)),
        SpendService.Live,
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
      resource: "spend",
      action: "get",
      group: "spend",
    },
  ),
  op(
    "spend_create",
    "spend create",
    "POST",
    "/api/organizations/:tenantId/spend",
    Schema.Struct({ ...Scope.fields, ...CreateSpend.fields }),
    SpendRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        SpendService.use((s) => s.create({ runId: i.runId, queueId: i.queueId, factoryId: i.factoryId, stageId: i.stageId, armId: i.armId, providerId: i.providerId, costKind: i.costKind, model: i.model, units: i.units, unit: i.unit, costMillicents: i.costMillicents, cached: i.cached, note: i.note })),
        SpendService.Live,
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
      resource: "spend",
      action: "create",
      group: "spend",
    },
  ),
  op(
    "spend_update",
    "spend update",
    "PATCH",
    "/api/organizations/:tenantId/spend/:id",
    Schema.Struct({ ...Resource.fields, ...UpdateSpend.fields }),
    SpendRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        SpendService.use((s) => s.update(i.id, { ...(i.runId !== undefined ? { runId: i.runId } : {}), ...(i.queueId !== undefined ? { queueId: i.queueId } : {}), ...(i.factoryId !== undefined ? { factoryId: i.factoryId } : {}), ...(i.stageId !== undefined ? { stageId: i.stageId } : {}), ...(i.armId !== undefined ? { armId: i.armId } : {}), ...(i.providerId !== undefined ? { providerId: i.providerId } : {}), ...(i.costKind !== undefined ? { costKind: i.costKind } : {}), ...(i.model !== undefined ? { model: i.model } : {}), ...(i.units !== undefined ? { units: i.units } : {}), ...(i.unit !== undefined ? { unit: i.unit } : {}), ...(i.costMillicents !== undefined ? { costMillicents: i.costMillicents } : {}), ...(i.cached !== undefined ? { cached: i.cached } : {}), ...(i.note !== undefined ? { note: i.note } : {}) })),
        SpendService.Live,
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
      resource: "spend",
      action: "update",
      group: "spend",
    },
  ),
  op(
    "spend_remove",
    "spend remove",
    "DELETE",
    "/api/organizations/:tenantId/spend/:id",
    Resource,
    SpendRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        SpendService.use((s) => s.remove(i.id)),
        SpendService.Live,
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
      resource: "spend",
      action: "remove",
      group: "spend",
    },
  ),
];
export const spendResource = {
  name: "spend",
  label: "Spend",
  scope: "organization",
  fields: [{"name":"runId","type":"text"},{"name":"queueId","type":"text"},{"name":"factoryId","type":"text"},{"name":"stageId","type":"text"},{"name":"armId","type":"text"},{"name":"providerId","type":"text"},{"name":"costKind","type":"text"},{"name":"model","type":"text"},{"name":"units","type":"integer"},{"name":"unit","type":"text"},{"name":"costMillicents","type":"integer"},{"name":"cached","type":"boolean"},{"name":"note","type":"text"}],
  operations: {
    list: "spend_list",
    get: "spend_get",
    create: "spend_create",
    update: "spend_update",
    remove: "spend_remove",
  },
} as const;
