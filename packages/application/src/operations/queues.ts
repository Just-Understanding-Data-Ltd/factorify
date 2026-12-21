import { Schema } from "effect";
import {
  QueuesListQuery,
  QueuesPageSchema,
  QueuesRow,
  QueuesService,
  CreateQueues,
  UpdateQueues,
} from "@tx-agent-kit/queues";
import { inTenant } from "../context";
import { op } from "../operation";

const Scope = Schema.Struct({ tenantId: Schema.String });
const Resource = Schema.Struct({
  tenantId: Schema.String,
  id: Schema.String,
});

export const queuesOperations = [
  op(
    "queues_list",
    "queues list",
    "GET",
    "/api/organizations/:tenantId/queues",
    Schema.Struct({
      ...Scope.fields,
      ...QueuesListQuery.InputSchema.fields,
    }),
    QueuesPageSchema,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        QueuesService.use((s) => s.list(i)),
        QueuesService.Live,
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
      resource: "queues",
      action: "list",
      group: "queues",
    },
  ),
  op(
    "queues_get",
    "queues get",
    "GET",
    "/api/organizations/:tenantId/queues/:id",
    Resource,
    QueuesRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        QueuesService.use((s) => s.get(i.id)),
        QueuesService.Live,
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
      resource: "queues",
      action: "get",
      group: "queues",
    },
  ),
  op(
    "queues_create",
    "queues create",
    "POST",
    "/api/organizations/:tenantId/queues",
    Schema.Struct({ ...Scope.fields, ...CreateQueues.fields }),
    QueuesRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        QueuesService.use((s) => s.create({ slug: i.slug, name: i.name, kind: i.kind, status: i.status, priorityPolicy: i.priorityPolicy, minConcurrency: i.minConcurrency, maxConcurrency: i.maxConcurrency, currentCwnd: i.currentCwnd, ssthresh: i.ssthresh, rttMinMs: i.rttMinMs, rttEwmaMs: i.rttEwmaMs, lastSignal: i.lastSignal, configJson: i.configJson })),
        QueuesService.Live,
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
      resource: "queues",
      action: "create",
      group: "queues",
    },
  ),
  op(
    "queues_update",
    "queues update",
    "PATCH",
    "/api/organizations/:tenantId/queues/:id",
    Schema.Struct({ ...Resource.fields, ...UpdateQueues.fields }),
    QueuesRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        QueuesService.use((s) => s.update(i.id, { ...(i.slug !== undefined ? { slug: i.slug } : {}), ...(i.name !== undefined ? { name: i.name } : {}), ...(i.kind !== undefined ? { kind: i.kind } : {}), ...(i.status !== undefined ? { status: i.status } : {}), ...(i.priorityPolicy !== undefined ? { priorityPolicy: i.priorityPolicy } : {}), ...(i.minConcurrency !== undefined ? { minConcurrency: i.minConcurrency } : {}), ...(i.maxConcurrency !== undefined ? { maxConcurrency: i.maxConcurrency } : {}), ...(i.currentCwnd !== undefined ? { currentCwnd: i.currentCwnd } : {}), ...(i.ssthresh !== undefined ? { ssthresh: i.ssthresh } : {}), ...(i.rttMinMs !== undefined ? { rttMinMs: i.rttMinMs } : {}), ...(i.rttEwmaMs !== undefined ? { rttEwmaMs: i.rttEwmaMs } : {}), ...(i.lastSignal !== undefined ? { lastSignal: i.lastSignal } : {}), ...(i.configJson !== undefined ? { configJson: i.configJson } : {}) })),
        QueuesService.Live,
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
      resource: "queues",
      action: "update",
      group: "queues",
    },
  ),
  op(
    "queues_remove",
    "queues remove",
    "DELETE",
    "/api/organizations/:tenantId/queues/:id",
    Resource,
    QueuesRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        QueuesService.use((s) => s.remove(i.id)),
        QueuesService.Live,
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
      resource: "queues",
      action: "remove",
      group: "queues",
    },
  ),
];
export const queuesResource = {
  name: "queues",
  label: "Queues",
  scope: "organization",
  fields: [{"name":"slug","type":"text"},{"name":"name","type":"text"},{"name":"kind","type":"text"},{"name":"status","type":"text"},{"name":"priorityPolicy","type":"text"},{"name":"minConcurrency","type":"integer"},{"name":"maxConcurrency","type":"integer"},{"name":"currentCwnd","type":"integer"},{"name":"ssthresh","type":"integer"},{"name":"rttMinMs","type":"integer"},{"name":"rttEwmaMs","type":"integer"},{"name":"lastSignal","type":"text"},{"name":"configJson","type":"text"}],
  operations: {
    list: "queues_list",
    get: "queues_get",
    create: "queues_create",
    update: "queues_update",
    remove: "queues_remove",
  },
} as const;
