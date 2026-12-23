import { Schema } from "effect";
import { FactoryEventEnvelopeSchema, FactoryEventRowSchema } from "@domains/factory-runs/api";
import { contract, PageEndFields, QueryCursor, QueryText, QueryWholeNumber, WRITE } from "./contract";

/** How many events of each type the log holds. */
export const EventCountsSchema = Schema.Array(Schema.Struct({ event_type: Schema.String, cnt: Schema.Finite }));

export const eventSchema = contract({
  id: "events.schema",
  summary: "Return the JSON Schema of the instrumentation event envelope.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/events/schema" },
  input: Schema.Struct({}),
  output: Schema.Struct({ schema: Schema.JsonObject }),
});

export const eventLog = contract({
  id: "events.log",
  summary: "Page through the instrumentation event log, newest first, filtered by type (several with commas), run, factory or worker.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/events/log" },
  input: Schema.Struct({
    eventType: QueryText("Only this type, or several with commas, such as run_created,run_passed."),
    runId: QueryText("Only those of this run."),
    factoryId: QueryText("Only those of this factory."),
    workerId: QueryText("Only those of this worker."),
    cursor: QueryCursor,
    limit: QueryWholeNumber(50, "How many, up to 200."),
  }),
  output: Schema.Struct({ events: Schema.Array(FactoryEventRowSchema), ...PageEndFields, countsByType: EventCountsSchema }),
});

export const ingestEvent = contract({
  id: "events.ingest",
  summary: "Record an instrumentation event from a worker, the CLI or the workbench.",
  details: "The sources `studio-worker` and `cli` need the worker token. The workbench may only report its own ui_* events, and nobody may report what the control plane itself did.",
  auth: "tailscale-operator",
  alsoFor: "workers",
  http: { method: "POST", path: "/v1/events/ingest", successStatus: 201 },
  input: FactoryEventEnvelopeSchema,
  output: Schema.Struct({ ok: Schema.Literal(true), eventId: Schema.String }),
  effects: WRITE,
});

export const contracts = [eventSchema, eventLog, ingestEvent] as const;
