import { Schema } from "effect";
import { defineListQuery, Filter } from "@tx-agent-kit/query";
import { AppHttpErrors } from "@tx-agent-kit/runtime/errors";

export const HostsSchema = Schema.Struct({
  id: Schema.String,
  tenantId: Schema.String,
  createdAt: Schema.Int,
  slug: Schema.String,
  name: Schema.String,
  sshTarget: Schema.String,
  status: Schema.String,
  capabilitiesJson: Schema.String,
  gpuCores: Schema.Int,
  ramGb: Schema.Int,
  diskFreeGb: Schema.Int,
  maxHeavySlots: Schema.Int,
  maxRenderSlots: Schema.Int,
  currentCwnd: Schema.Int,
  lastHeartbeatAt: Schema.String,
});
export type HostsRecord = typeof HostsSchema.Type;
export const HostsRow = HostsSchema;

export const CreateHosts = Schema.Struct({
  slug: Schema.String,
  name: Schema.String,
  sshTarget: Schema.String,
  status: Schema.String,
  capabilitiesJson: Schema.String,
  gpuCores: Schema.Int,
  ramGb: Schema.Int,
  diskFreeGb: Schema.Int,
  maxHeavySlots: Schema.Int,
  maxRenderSlots: Schema.Int,
  currentCwnd: Schema.Int,
  lastHeartbeatAt: Schema.String,
});

export const UpdateHosts = Schema.Struct({
  slug: Schema.optional(CreateHosts.fields.slug),
  name: Schema.optional(CreateHosts.fields.name),
  sshTarget: Schema.optional(CreateHosts.fields.sshTarget),
  status: Schema.optional(CreateHosts.fields.status),
  capabilitiesJson: Schema.optional(CreateHosts.fields.capabilitiesJson),
  gpuCores: Schema.optional(CreateHosts.fields.gpuCores),
  ramGb: Schema.optional(CreateHosts.fields.ramGb),
  diskFreeGb: Schema.optional(CreateHosts.fields.diskFreeGb),
  maxHeavySlots: Schema.optional(CreateHosts.fields.maxHeavySlots),
  maxRenderSlots: Schema.optional(CreateHosts.fields.maxRenderSlots),
  currentCwnd: Schema.optional(CreateHosts.fields.currentCwnd),
  lastHeartbeatAt: Schema.optional(CreateHosts.fields.lastHeartbeatAt),
}).pipe(Schema.check(Schema.isMinProperties(1)));

export const HostsListQuery = defineListQuery({
  name: "hosts.hosts",
  defaultSort: { field: "createdAt", order: "desc" },
  sortable: ["createdAt", "id"],
  filters: {
    slug: Filter.text(),
    name: Filter.text(),
    sshTarget: Filter.text(),
    status: Filter.text(),
    capabilitiesJson: Filter.text(),
    gpuCores: Filter.number(),
    ramGb: Filter.number(),
    diskFreeGb: Filter.number(),
    maxHeavySlots: Filter.number(),
    maxRenderSlots: Filter.number(),
    currentCwnd: Filter.number(),
    lastHeartbeatAt: Filter.text(),
  },
});

export const HostsPageSchema = HostsListQuery.PageSchema(
  HostsSchema,
);

export const HostsErrors = AppHttpErrors;

export * from "./lanes";
