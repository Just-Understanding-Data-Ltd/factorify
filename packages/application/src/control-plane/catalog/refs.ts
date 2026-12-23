import { Schema } from "effect";
import { ExternalRefLookupSchema, ExternalRefRecordInputSchema } from "../schemas";
import { contract, QueryWholeNumber } from "./contract";

export const recordRef = contract({
  id: "refs.record",
  summary: "Record an external ref linking a run to an item created in another system (for work posted by hand).",
  auth: "tailscale-operator",
  http: {
    method: "POST",
    path: "/v1/refs",
    successStatus: 201,
    status: ({ created }: { readonly created: boolean }) => (created ? 201 : 200),
  },
  input: ExternalRefRecordInputSchema,
});

export const listRefs = contract({
  id: "refs.list",
  summary: "List external refs newest first by publishedAt, optionally filtered by run, factory, system, or publish window.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/refs" },
  input: Schema.Struct({
    runId: Schema.optional(Schema.String),
    factoryId: Schema.optional(Schema.String),
    system: Schema.optional(Schema.String),
    publishedBefore: Schema.optional(Schema.String),
    publishedAfter: Schema.optional(Schema.String),
    limit: QueryWholeNumber(100),
  }),
});

export const findRef = contract({
  id: "refs.find",
  summary: "Look up an external ref by its unique (system, kind, externalId) identity.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/refs/:system/:kind/:externalId" },
  input: ExternalRefLookupSchema,
});

export const refContracts = [recordRef, listRefs, findRef] as const;
