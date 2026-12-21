import { Schema } from "effect";
import { defineListQuery, Filter } from "@tx-agent-kit/query";
import { AppHttpErrors } from "@tx-agent-kit/runtime/errors";

export const AgentsSchema = Schema.Struct({
  id: Schema.String,
  tenantId: Schema.String,
  createdAt: Schema.Int,
  slug: Schema.String,
  name: Schema.String,
  protocol: Schema.String,
  accountEmail: Schema.String,
  hostSlug: Schema.String,
  defaultModel: Schema.String,
  fallbackSlugsJson: Schema.String,
  status: Schema.String,
  fiveHourRemainingPct: Schema.Int,
  weeklyRemainingPct: Schema.Int,
  reserveFloorPct: Schema.Int,
  resetsAt: Schema.String,
});
export type AgentsRecord = typeof AgentsSchema.Type;
export const AgentsRow = AgentsSchema;

export const CreateAgents = Schema.Struct({
  slug: Schema.String,
  name: Schema.String,
  protocol: Schema.String,
  accountEmail: Schema.String,
  hostSlug: Schema.String,
  defaultModel: Schema.String,
  fallbackSlugsJson: Schema.String,
  status: Schema.String,
  fiveHourRemainingPct: Schema.Int,
  weeklyRemainingPct: Schema.Int,
  reserveFloorPct: Schema.Int,
  resetsAt: Schema.String,
});

export const UpdateAgents = Schema.Struct({
  slug: Schema.optional(CreateAgents.fields.slug),
  name: Schema.optional(CreateAgents.fields.name),
  protocol: Schema.optional(CreateAgents.fields.protocol),
  accountEmail: Schema.optional(CreateAgents.fields.accountEmail),
  hostSlug: Schema.optional(CreateAgents.fields.hostSlug),
  defaultModel: Schema.optional(CreateAgents.fields.defaultModel),
  fallbackSlugsJson: Schema.optional(CreateAgents.fields.fallbackSlugsJson),
  status: Schema.optional(CreateAgents.fields.status),
  fiveHourRemainingPct: Schema.optional(CreateAgents.fields.fiveHourRemainingPct),
  weeklyRemainingPct: Schema.optional(CreateAgents.fields.weeklyRemainingPct),
  reserveFloorPct: Schema.optional(CreateAgents.fields.reserveFloorPct),
  resetsAt: Schema.optional(CreateAgents.fields.resetsAt),
}).pipe(Schema.check(Schema.isMinProperties(1)));

export const AgentsListQuery = defineListQuery({
  name: "agents.agents",
  defaultSort: { field: "createdAt", order: "desc" },
  sortable: ["createdAt", "id"],
  filters: {
    slug: Filter.text(),
    name: Filter.text(),
    protocol: Filter.text(),
    accountEmail: Filter.text(),
    hostSlug: Filter.text(),
    defaultModel: Filter.text(),
    fallbackSlugsJson: Filter.text(),
    status: Filter.text(),
    fiveHourRemainingPct: Filter.number(),
    weeklyRemainingPct: Filter.number(),
    reserveFloorPct: Filter.number(),
    resetsAt: Filter.text(),
  },
});

export const AgentsPageSchema = AgentsListQuery.PageSchema(
  AgentsSchema,
);

export const AgentsErrors = AppHttpErrors;
