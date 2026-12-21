import { Schema } from "effect";
import {
  AgentsListQuery,
  AgentsPageSchema,
  AgentsRow,
  AgentsService,
  CreateAgents,
  UpdateAgents,
} from "@tx-agent-kit/agents";
import { inTenant } from "../context";
import { op } from "../operation";

const Scope = Schema.Struct({ tenantId: Schema.String });
const Resource = Schema.Struct({
  tenantId: Schema.String,
  id: Schema.String,
});

export const agentsOperations = [
  op(
    "agents_list",
    "agents list",
    "GET",
    "/api/organizations/:tenantId/agents",
    Schema.Struct({
      ...Scope.fields,
      ...AgentsListQuery.InputSchema.fields,
    }),
    AgentsPageSchema,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        AgentsService.use((s) => s.list(i)),
        AgentsService.Live,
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
      resource: "agents",
      action: "list",
      group: "agents",
    },
  ),
  op(
    "agents_get",
    "agents get",
    "GET",
    "/api/organizations/:tenantId/agents/:id",
    Resource,
    AgentsRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        AgentsService.use((s) => s.get(i.id)),
        AgentsService.Live,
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
      resource: "agents",
      action: "get",
      group: "agents",
    },
  ),
  op(
    "agents_create",
    "agents create",
    "POST",
    "/api/organizations/:tenantId/agents",
    Schema.Struct({ ...Scope.fields, ...CreateAgents.fields }),
    AgentsRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        AgentsService.use((s) => s.create({ slug: i.slug, name: i.name, protocol: i.protocol, accountEmail: i.accountEmail, hostSlug: i.hostSlug, defaultModel: i.defaultModel, fallbackSlugsJson: i.fallbackSlugsJson, status: i.status, fiveHourRemainingPct: i.fiveHourRemainingPct, weeklyRemainingPct: i.weeklyRemainingPct, reserveFloorPct: i.reserveFloorPct, resetsAt: i.resetsAt })),
        AgentsService.Live,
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
      resource: "agents",
      action: "create",
      group: "agents",
    },
  ),
  op(
    "agents_update",
    "agents update",
    "PATCH",
    "/api/organizations/:tenantId/agents/:id",
    Schema.Struct({ ...Resource.fields, ...UpdateAgents.fields }),
    AgentsRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        AgentsService.use((s) => s.update(i.id, { ...(i.slug !== undefined ? { slug: i.slug } : {}), ...(i.name !== undefined ? { name: i.name } : {}), ...(i.protocol !== undefined ? { protocol: i.protocol } : {}), ...(i.accountEmail !== undefined ? { accountEmail: i.accountEmail } : {}), ...(i.hostSlug !== undefined ? { hostSlug: i.hostSlug } : {}), ...(i.defaultModel !== undefined ? { defaultModel: i.defaultModel } : {}), ...(i.fallbackSlugsJson !== undefined ? { fallbackSlugsJson: i.fallbackSlugsJson } : {}), ...(i.status !== undefined ? { status: i.status } : {}), ...(i.fiveHourRemainingPct !== undefined ? { fiveHourRemainingPct: i.fiveHourRemainingPct } : {}), ...(i.weeklyRemainingPct !== undefined ? { weeklyRemainingPct: i.weeklyRemainingPct } : {}), ...(i.reserveFloorPct !== undefined ? { reserveFloorPct: i.reserveFloorPct } : {}), ...(i.resetsAt !== undefined ? { resetsAt: i.resetsAt } : {}) })),
        AgentsService.Live,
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
      resource: "agents",
      action: "update",
      group: "agents",
    },
  ),
  op(
    "agents_remove",
    "agents remove",
    "DELETE",
    "/api/organizations/:tenantId/agents/:id",
    Resource,
    AgentsRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        AgentsService.use((s) => s.remove(i.id)),
        AgentsService.Live,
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
      resource: "agents",
      action: "remove",
      group: "agents",
    },
  ),
];
export const agentsResource = {
  name: "agents",
  label: "Agents",
  scope: "organization",
  fields: [{"name":"slug","type":"text"},{"name":"name","type":"text"},{"name":"protocol","type":"text"},{"name":"accountEmail","type":"text"},{"name":"hostSlug","type":"text"},{"name":"defaultModel","type":"text"},{"name":"fallbackSlugsJson","type":"text"},{"name":"status","type":"text"},{"name":"fiveHourRemainingPct","type":"integer"},{"name":"weeklyRemainingPct","type":"integer"},{"name":"reserveFloorPct","type":"integer"},{"name":"resetsAt","type":"text"}],
  operations: {
    list: "agents_list",
    get: "agents_get",
    create: "agents_create",
    update: "agents_update",
    remove: "agents_remove",
  },
} as const;
