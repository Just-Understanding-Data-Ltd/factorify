import { ExternalRefSchema } from "@domains/factory-runs/api";
import { ExternalRefKeySchema, MomentSchema, PublishedRefSchema } from "@factorify/sdk/protocol";
import { Schema } from "effect";
import { contract, PageEndFields, QueryCursor, QueryPageSize, QueryText, RunIdInput, WRITE_IDEMPOTENT } from "../../platform/contract";

const QueryMoment = (description: string) => Schema.optional(MomentSchema).annotate({ description });

export const recordRef = contract({
  id: "refs.record",
  summary: "Record that a run made something in another system, such as an article that somebody posted by hand.",
  details:
    "A step does this itself with `publishRef`. What a `system`, `kind` and `externalId` name belongs to one run: recording it again changes nothing, unless a rewind had set it aside, and then it stands again. Give the run's step that made it as `stepName`, and a rewind past that step sets it aside.",
  auth: "tailscale-operator",
  http: {
    method: "POST",
    path: "/v1/refs",
    status: ({ created }: { readonly created: boolean }) => (created ? 201 : 200),
    otherStatuses: { 201: "It is new, or stands again", 409: "It is another run's, which the message names" },
  },
  input: Schema.Struct({ ...PublishedRefSchema.fields, stepName: Schema.optional(Schema.String), ...RunIdInput.fields }),
  output: Schema.Struct({ ok: Schema.Literal(true), ref: ExternalRefSchema, created: Schema.Boolean }),
  effects: WRITE_IDEMPOTENT,
});

export const listRefs = contract({
  id: "refs.list",
  summary: "Page through what runs made in other systems, the last published first, filtered by run, factory, system or time.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/refs" },
  input: Schema.Struct({
    runId: QueryText("Only what this run made."),
    factoryId: QueryText("Only what the runs of this factory made."),
    system: QueryText("Only what is in this system."),
    publishedAfter: QueryMoment("Only what was published at this time or later."),
    publishedBefore: QueryMoment("Only what was published at this time or earlier."),
    cursor: QueryCursor,
    limit: QueryPageSize(100),
  }),
  output: Schema.Struct({ refs: Schema.Array(ExternalRefSchema), ...PageEndFields }),
});

export const findRef = contract({
  id: "refs.find",
  summary: "Find what a run made in another system by its id there, and so the run.",
  details: "`superseded_at` says when a rewind set it aside, and is null while it stands.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/refs/:system/:kind/:externalId" },
  input: ExternalRefKeySchema,
  output: Schema.Struct({ ref: ExternalRefSchema }),
});

export const contracts = [recordRef, listRefs, findRef] as const;
