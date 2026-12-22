import { Schema } from "effect";
import { FactoryEventEnvelopeSchema } from "@factorify/factory-runs/api";
import { contract } from "./contract";

export const eventSchema = contract({
  id: "events.schema",
  summary: "Return the JSON Schema of the instrumentation event envelope.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/events/schema" },
  input: Schema.Struct({}),
});

export const eventLog = contract({
  id: "events.log",
  summary: "Page through the instrumentation event log, newest first, filtered by type (several with commas), run, factory or worker.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/events/log" },
  input: Schema.Struct({
    eventType: Schema.optional(Schema.String),
    runId: Schema.optional(Schema.String),
    factoryId: Schema.optional(Schema.String),
    workerId: Schema.optional(Schema.String),
    cursor: Schema.optional(Schema.String),
    limit: Schema.optional(Schema.Union([Schema.Number, Schema.String])),
  }),
});

export const ingestEvent = contract({
  id: "events.ingest",
  summary: "Record an instrumentation event from a worker, the CLI or the workbench.",
  auth: "tailscale-operator",
  alsoFor: "workers",
  http: { method: "POST", path: "/v1/events/ingest", successStatus: 201 },
  input: FactoryEventEnvelopeSchema,
});

export const eventContracts = [eventSchema, eventLog, ingestEvent] as const;