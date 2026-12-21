import { Schema } from "effect";
import { defineListQuery, Filter } from "@tx-agent-kit/query";
import { AppHttpErrors } from "@tx-agent-kit/runtime/errors";

export const QueuesSchema = Schema.Struct({
  id: Schema.String,
  tenantId: Schema.String,
  createdAt: Schema.Int,
  slug: Schema.String,
  name: Schema.String,
  kind: Schema.String,
  status: Schema.String,
  priorityPolicy: Schema.String,
  minConcurrency: Schema.Int,
  maxConcurrency: Schema.Int,
  currentCwnd: Schema.Int,
  ssthresh: Schema.Int,
  rttMinMs: Schema.Int,
  rttEwmaMs: Schema.Int,
  lastSignal: Schema.String,
  configJson: Schema.String,
});
export type QueuesRecord = typeof QueuesSchema.Type;
export const QueuesRow = QueuesSchema;

export const CreateQueues = Schema.Struct({
  slug: Schema.String,
  name: Schema.String,
  kind: Schema.String,
  status: Schema.String,
  priorityPolicy: Schema.String,
  minConcurrency: Schema.Int,
  maxConcurrency: Schema.Int,
  currentCwnd: Schema.Int,
  ssthresh: Schema.Int,
  rttMinMs: Schema.Int,
  rttEwmaMs: Schema.Int,
  lastSignal: Schema.String,
  configJson: Schema.String,
});

export const UpdateQueues = Schema.Struct({
  slug: Schema.optional(CreateQueues.fields.slug),
  name: Schema.optional(CreateQueues.fields.name),
  kind: Schema.optional(CreateQueues.fields.kind),
  status: Schema.optional(CreateQueues.fields.status),
  priorityPolicy: Schema.optional(CreateQueues.fields.priorityPolicy),
  minConcurrency: Schema.optional(CreateQueues.fields.minConcurrency),
  maxConcurrency: Schema.optional(CreateQueues.fields.maxConcurrency),
  currentCwnd: Schema.optional(CreateQueues.fields.currentCwnd),
  ssthresh: Schema.optional(CreateQueues.fields.ssthresh),
  rttMinMs: Schema.optional(CreateQueues.fields.rttMinMs),
  rttEwmaMs: Schema.optional(CreateQueues.fields.rttEwmaMs),
  lastSignal: Schema.optional(CreateQueues.fields.lastSignal),
  configJson: Schema.optional(CreateQueues.fields.configJson),
}).pipe(Schema.check(Schema.isMinProperties(1)));

export const QueuesListQuery = defineListQuery({
  name: "queues.queues",
  defaultSort: { field: "createdAt", order: "desc" },
  sortable: ["createdAt", "id"],
  filters: {
    slug: Filter.text(),
    name: Filter.text(),
    kind: Filter.text(),
    status: Filter.text(),
    priorityPolicy: Filter.text(),
    minConcurrency: Filter.number(),
    maxConcurrency: Filter.number(),
    currentCwnd: Filter.number(),
    ssthresh: Filter.number(),
    rttMinMs: Filter.number(),
    rttEwmaMs: Filter.number(),
    lastSignal: Filter.text(),
    configJson: Filter.text(),
  },
});

export const QueuesPageSchema = QueuesListQuery.PageSchema(
  QueuesSchema,
);

export const QueuesErrors = AppHttpErrors;
