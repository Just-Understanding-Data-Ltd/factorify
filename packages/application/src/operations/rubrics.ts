import { Schema } from "effect";
import {
  RubricsListQuery,
  RubricsPageSchema,
  RubricsRow,
  RubricsService,
  CreateRubrics,
  UpdateRubrics,
} from "@tx-agent-kit/rubrics";
import { inTenant } from "../context";
import { op } from "../operation";

const Scope = Schema.Struct({ tenantId: Schema.String });
const Resource = Schema.Struct({
  tenantId: Schema.String,
  id: Schema.String,
});

export const rubricsOperations = [
  op(
    "rubrics_list",
    "rubrics list",
    "GET",
    "/api/organizations/:tenantId/rubrics",
    Schema.Struct({
      ...Scope.fields,
      ...RubricsListQuery.InputSchema.fields,
    }),
    RubricsPageSchema,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        RubricsService.use((s) => s.list(i)),
        RubricsService.Live,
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
      resource: "rubrics",
      action: "list",
      group: "rubrics",
    },
  ),
  op(
    "rubrics_get",
    "rubrics get",
    "GET",
    "/api/organizations/:tenantId/rubrics/:id",
    Resource,
    RubricsRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        RubricsService.use((s) => s.get(i.id)),
        RubricsService.Live,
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
      resource: "rubrics",
      action: "get",
      group: "rubrics",
    },
  ),
  op(
    "rubrics_create",
    "rubrics create",
    "POST",
    "/api/organizations/:tenantId/rubrics",
    Schema.Struct({ ...Scope.fields, ...CreateRubrics.fields }),
    RubricsRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        RubricsService.use((s) => s.create({ slug: i.slug, name: i.name, version: i.version, sha256: i.sha256, appliesToOutputTypesJson: i.appliesToOutputTypesJson, passThreshold: i.passThreshold, samples: i.samples, criteriaJson: i.criteriaJson })),
        RubricsService.Live,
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
      resource: "rubrics",
      action: "create",
      group: "rubrics",
    },
  ),
  op(
    "rubrics_update",
    "rubrics update",
    "PATCH",
    "/api/organizations/:tenantId/rubrics/:id",
    Schema.Struct({ ...Resource.fields, ...UpdateRubrics.fields }),
    RubricsRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        RubricsService.use((s) => s.update(i.id, { ...(i.slug !== undefined ? { slug: i.slug } : {}), ...(i.name !== undefined ? { name: i.name } : {}), ...(i.version !== undefined ? { version: i.version } : {}), ...(i.sha256 !== undefined ? { sha256: i.sha256 } : {}), ...(i.appliesToOutputTypesJson !== undefined ? { appliesToOutputTypesJson: i.appliesToOutputTypesJson } : {}), ...(i.passThreshold !== undefined ? { passThreshold: i.passThreshold } : {}), ...(i.samples !== undefined ? { samples: i.samples } : {}), ...(i.criteriaJson !== undefined ? { criteriaJson: i.criteriaJson } : {}) })),
        RubricsService.Live,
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
      resource: "rubrics",
      action: "update",
      group: "rubrics",
    },
  ),
  op(
    "rubrics_remove",
    "rubrics remove",
    "DELETE",
    "/api/organizations/:tenantId/rubrics/:id",
    Resource,
    RubricsRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        RubricsService.use((s) => s.remove(i.id)),
        RubricsService.Live,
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
      resource: "rubrics",
      action: "remove",
      group: "rubrics",
    },
  ),
];
export const rubricsResource = {
  name: "rubrics",
  label: "Rubrics",
  scope: "organization",
  fields: [{"name":"slug","type":"text"},{"name":"name","type":"text"},{"name":"version","type":"text"},{"name":"sha256","type":"text"},{"name":"appliesToOutputTypesJson","type":"text"},{"name":"passThreshold","type":"integer"},{"name":"samples","type":"integer"},{"name":"criteriaJson","type":"text"}],
  operations: {
    list: "rubrics_list",
    get: "rubrics_get",
    create: "rubrics_create",
    update: "rubrics_update",
    remove: "rubrics_remove",
  },
} as const;
