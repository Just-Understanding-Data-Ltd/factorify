import { Schema } from "effect";
import {
  HostsListQuery,
  HostsPageSchema,
  HostsRow,
  HostsService,
  CreateHosts,
  UpdateHosts,
} from "@tx-agent-kit/hosts";
import { inTenant } from "../context";
import { op } from "../operation";

const Scope = Schema.Struct({ tenantId: Schema.String });
const Resource = Schema.Struct({
  tenantId: Schema.String,
  id: Schema.String,
});

export const hostsOperations = [
  op(
    "hosts_list",
    "hosts list",
    "GET",
    "/api/organizations/:tenantId/hosts",
    Schema.Struct({
      ...Scope.fields,
      ...HostsListQuery.InputSchema.fields,
    }),
    HostsPageSchema,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        HostsService.use((s) => s.list(i)),
        HostsService.Live,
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
      resource: "hosts",
      action: "list",
      group: "hosts",
    },
  ),
  op(
    "hosts_get",
    "hosts get",
    "GET",
    "/api/organizations/:tenantId/hosts/:id",
    Resource,
    HostsRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        HostsService.use((s) => s.get(i.id)),
        HostsService.Live,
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
      resource: "hosts",
      action: "get",
      group: "hosts",
    },
  ),
  op(
    "hosts_create",
    "hosts create",
    "POST",
    "/api/organizations/:tenantId/hosts",
    Schema.Struct({ ...Scope.fields, ...CreateHosts.fields }),
    HostsRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        HostsService.use((s) => s.create({ slug: i.slug, name: i.name, sshTarget: i.sshTarget, status: i.status, capabilitiesJson: i.capabilitiesJson, gpuCores: i.gpuCores, ramGb: i.ramGb, diskFreeGb: i.diskFreeGb, maxHeavySlots: i.maxHeavySlots, maxRenderSlots: i.maxRenderSlots, currentCwnd: i.currentCwnd, lastHeartbeatAt: i.lastHeartbeatAt })),
        HostsService.Live,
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
      resource: "hosts",
      action: "create",
      group: "hosts",
    },
  ),
  op(
    "hosts_update",
    "hosts update",
    "PATCH",
    "/api/organizations/:tenantId/hosts/:id",
    Schema.Struct({ ...Resource.fields, ...UpdateHosts.fields }),
    HostsRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        HostsService.use((s) => s.update(i.id, { ...(i.slug !== undefined ? { slug: i.slug } : {}), ...(i.name !== undefined ? { name: i.name } : {}), ...(i.sshTarget !== undefined ? { sshTarget: i.sshTarget } : {}), ...(i.status !== undefined ? { status: i.status } : {}), ...(i.capabilitiesJson !== undefined ? { capabilitiesJson: i.capabilitiesJson } : {}), ...(i.gpuCores !== undefined ? { gpuCores: i.gpuCores } : {}), ...(i.ramGb !== undefined ? { ramGb: i.ramGb } : {}), ...(i.diskFreeGb !== undefined ? { diskFreeGb: i.diskFreeGb } : {}), ...(i.maxHeavySlots !== undefined ? { maxHeavySlots: i.maxHeavySlots } : {}), ...(i.maxRenderSlots !== undefined ? { maxRenderSlots: i.maxRenderSlots } : {}), ...(i.currentCwnd !== undefined ? { currentCwnd: i.currentCwnd } : {}), ...(i.lastHeartbeatAt !== undefined ? { lastHeartbeatAt: i.lastHeartbeatAt } : {}) })),
        HostsService.Live,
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
      resource: "hosts",
      action: "update",
      group: "hosts",
    },
  ),
  op(
    "hosts_remove",
    "hosts remove",
    "DELETE",
    "/api/organizations/:tenantId/hosts/:id",
    Resource,
    HostsRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        HostsService.use((s) => s.remove(i.id)),
        HostsService.Live,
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
      resource: "hosts",
      action: "remove",
      group: "hosts",
    },
  ),
];
export const hostsResource = {
  name: "hosts",
  label: "Hosts",
  scope: "organization",
  fields: [{"name":"slug","type":"text"},{"name":"name","type":"text"},{"name":"sshTarget","type":"text"},{"name":"status","type":"text"},{"name":"capabilitiesJson","type":"text"},{"name":"gpuCores","type":"integer"},{"name":"ramGb","type":"integer"},{"name":"diskFreeGb","type":"integer"},{"name":"maxHeavySlots","type":"integer"},{"name":"maxRenderSlots","type":"integer"},{"name":"currentCwnd","type":"integer"},{"name":"lastHeartbeatAt","type":"text"}],
  operations: {
    list: "hosts_list",
    get: "hosts_get",
    create: "hosts_create",
    update: "hosts_update",
    remove: "hosts_remove",
  },
} as const;
