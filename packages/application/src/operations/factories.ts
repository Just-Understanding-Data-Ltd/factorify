import { Schema } from "effect";
import {
  FactoriesListQuery,
  FactoriesPageSchema,
  FactoriesRow,
  FactoriesService,
  CreateFactories,
  UpdateFactories,
} from "@tx-agent-kit/factories";
import { inTenant } from "../context";
import { op } from "../operation";

const Scope = Schema.Struct({ tenantId: Schema.String });
const Resource = Schema.Struct({
  tenantId: Schema.String,
  id: Schema.String,
});

export const factoriesOperations = [
  op(
    "factories_list",
    "factories list",
    "GET",
    "/api/organizations/:tenantId/factories",
    Schema.Struct({
      ...Scope.fields,
      ...FactoriesListQuery.InputSchema.fields,
    }),
    FactoriesPageSchema,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        FactoriesService.use((s) => s.list(i)),
        FactoriesService.Live,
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
      resource: "factories",
      action: "list",
      group: "factories",
    },
  ),
  op(
    "factories_get",
    "factories get",
    "GET",
    "/api/organizations/:tenantId/factories/:id",
    Resource,
    FactoriesRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        FactoriesService.use((s) => s.get(i.id)),
        FactoriesService.Live,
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
      resource: "factories",
      action: "get",
      group: "factories",
    },
  ),
  op(
    "factories_create",
    "factories create",
    "POST",
    "/api/organizations/:tenantId/factories",
    Schema.Struct({ ...Scope.fields, ...CreateFactories.fields }),
    FactoriesRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        FactoriesService.use((s) => s.create({ slug: i.slug, name: i.name, version: i.version, outputType: i.outputType, status: i.status, stagesJson: i.stagesJson, armSpaceJson: i.armSpaceJson, banditPolicyJson: i.banditPolicyJson, defaultRubricIdsJson: i.defaultRubricIdsJson })),
        FactoriesService.Live,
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
      resource: "factories",
      action: "create",
      group: "factories",
    },
  ),
  op(
    "factories_update",
    "factories update",
    "PATCH",
    "/api/organizations/:tenantId/factories/:id",
    Schema.Struct({ ...Resource.fields, ...UpdateFactories.fields }),
    FactoriesRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        FactoriesService.use((s) => s.update(i.id, { ...(i.slug !== undefined ? { slug: i.slug } : {}), ...(i.name !== undefined ? { name: i.name } : {}), ...(i.version !== undefined ? { version: i.version } : {}), ...(i.outputType !== undefined ? { outputType: i.outputType } : {}), ...(i.status !== undefined ? { status: i.status } : {}), ...(i.stagesJson !== undefined ? { stagesJson: i.stagesJson } : {}), ...(i.armSpaceJson !== undefined ? { armSpaceJson: i.armSpaceJson } : {}), ...(i.banditPolicyJson !== undefined ? { banditPolicyJson: i.banditPolicyJson } : {}), ...(i.defaultRubricIdsJson !== undefined ? { defaultRubricIdsJson: i.defaultRubricIdsJson } : {}) })),
        FactoriesService.Live,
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
      resource: "factories",
      action: "update",
      group: "factories",
    },
  ),
  op(
    "factories_remove",
    "factories remove",
    "DELETE",
    "/api/organizations/:tenantId/factories/:id",
    Resource,
    FactoriesRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        FactoriesService.use((s) => s.remove(i.id)),
        FactoriesService.Live,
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
      resource: "factories",
      action: "remove",
      group: "factories",
    },
  ),
];
export const factoriesResource = {
  name: "factories",
  label: "Factories",
  scope: "organization",
  fields: [{"name":"slug","type":"text"},{"name":"name","type":"text"},{"name":"version","type":"text"},{"name":"outputType","type":"text"},{"name":"status","type":"text"},{"name":"stagesJson","type":"text"},{"name":"armSpaceJson","type":"text"},{"name":"banditPolicyJson","type":"text"},{"name":"defaultRubricIdsJson","type":"text"}],
  operations: {
    list: "factories_list",
    get: "factories_get",
    create: "factories_create",
    update: "factories_update",
    remove: "factories_remove",
  },
} as const;
