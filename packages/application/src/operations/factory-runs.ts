import { Schema } from "effect";
import {
  FactoryRunsListQuery,
  FactoryRunsPageSchema,
  FactoryRunsRow,
  FactoryRunsService,
  CreateFactoryRuns,
  UpdateFactoryRuns,
} from "@tx-agent-kit/factory-runs";
import { inTenant } from "../context";
import { op } from "../operation";

const Scope = Schema.Struct({ tenantId: Schema.String });
const Resource = Schema.Struct({
  tenantId: Schema.String,
  id: Schema.String,
});

export const factory_runsOperations = [
  op(
    "factory_runs_list",
    "factory-runs list",
    "GET",
    "/api/organizations/:tenantId/factory-runs",
    Schema.Struct({
      ...Scope.fields,
      ...FactoryRunsListQuery.InputSchema.fields,
    }),
    FactoryRunsPageSchema,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        FactoryRunsService.use((s) => s.list(i)),
        FactoryRunsService.Live,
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
      resource: "factory-runs",
      action: "list",
      group: "factory_runs",
    },
  ),
  op(
    "factory_runs_get",
    "factory-runs get",
    "GET",
    "/api/organizations/:tenantId/factory-runs/:id",
    Resource,
    FactoryRunsRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        FactoryRunsService.use((s) => s.get(i.id)),
        FactoryRunsService.Live,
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
      resource: "factory-runs",
      action: "get",
      group: "factory_runs",
    },
  ),
  op(
    "factory_runs_create",
    "factory-runs create",
    "POST",
    "/api/organizations/:tenantId/factory-runs",
    Schema.Struct({ ...Scope.fields, ...CreateFactoryRuns.fields }),
    FactoryRunsRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        FactoryRunsService.use((s) => s.create({ slug: i.slug, factoryId: i.factoryId, queueId: i.queueId, armId: i.armId, status: i.status, currentStage: i.currentStage, outputType: i.outputType, artifactUri: i.artifactUri, artifactSha256: i.artifactSha256, manifestJson: i.manifestJson, stageStateJson: i.stageStateJson, score0to100: i.score0to100, costMillicents: i.costMillicents, durationMs: i.durationMs, errorMessage: i.errorMessage })),
        FactoryRunsService.Live,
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
      resource: "factory-runs",
      action: "create",
      group: "factory_runs",
    },
  ),
  op(
    "factory_runs_update",
    "factory-runs update",
    "PATCH",
    "/api/organizations/:tenantId/factory-runs/:id",
    Schema.Struct({ ...Resource.fields, ...UpdateFactoryRuns.fields }),
    FactoryRunsRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        FactoryRunsService.use((s) => s.update(i.id, { ...(i.slug !== undefined ? { slug: i.slug } : {}), ...(i.factoryId !== undefined ? { factoryId: i.factoryId } : {}), ...(i.queueId !== undefined ? { queueId: i.queueId } : {}), ...(i.armId !== undefined ? { armId: i.armId } : {}), ...(i.status !== undefined ? { status: i.status } : {}), ...(i.currentStage !== undefined ? { currentStage: i.currentStage } : {}), ...(i.outputType !== undefined ? { outputType: i.outputType } : {}), ...(i.artifactUri !== undefined ? { artifactUri: i.artifactUri } : {}), ...(i.artifactSha256 !== undefined ? { artifactSha256: i.artifactSha256 } : {}), ...(i.manifestJson !== undefined ? { manifestJson: i.manifestJson } : {}), ...(i.stageStateJson !== undefined ? { stageStateJson: i.stageStateJson } : {}), ...(i.score0to100 !== undefined ? { score0to100: i.score0to100 } : {}), ...(i.costMillicents !== undefined ? { costMillicents: i.costMillicents } : {}), ...(i.durationMs !== undefined ? { durationMs: i.durationMs } : {}), ...(i.errorMessage !== undefined ? { errorMessage: i.errorMessage } : {}) })),
        FactoryRunsService.Live,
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
      resource: "factory-runs",
      action: "update",
      group: "factory_runs",
    },
  ),
  op(
    "factory_runs_remove",
    "factory-runs remove",
    "DELETE",
    "/api/organizations/:tenantId/factory-runs/:id",
    Resource,
    FactoryRunsRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        FactoryRunsService.use((s) => s.remove(i.id)),
        FactoryRunsService.Live,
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
      resource: "factory-runs",
      action: "remove",
      group: "factory_runs",
    },
  ),
];
export const factory_runsResource = {
  name: "factory-runs",
  label: "FactoryRuns",
  scope: "organization",
  fields: [{"name":"slug","type":"text"},{"name":"factoryId","type":"text"},{"name":"queueId","type":"text"},{"name":"armId","type":"text"},{"name":"status","type":"text"},{"name":"currentStage","type":"text"},{"name":"outputType","type":"text"},{"name":"artifactUri","type":"text"},{"name":"artifactSha256","type":"text"},{"name":"manifestJson","type":"text"},{"name":"stageStateJson","type":"text"},{"name":"score0to100","type":"integer"},{"name":"costMillicents","type":"integer"},{"name":"durationMs","type":"integer"},{"name":"errorMessage","type":"text"}],
  operations: {
    list: "factory_runs_list",
    get: "factory_runs_get",
    create: "factory_runs_create",
    update: "factory_runs_update",
    remove: "factory_runs_remove",
  },
} as const;
