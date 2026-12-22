/**
 * The instrumentation event log: its JSON Schema, a filtered keyset page of past events, and ingest
 * of events from workers, the CLI and the workbench. The live stream is served by the transport.
 */
import { Effect, Schema } from "effect";
import { buildInstrumentationJsonSchema, type FactoryEventType } from "@tx-agent-kit/factory-runs";
import { ControlPlaneError } from "../schemas";
import { CallerSchema, mayActAsWorker, useCase } from "../use-case";
import * as contract from "../catalog/events";

/** The workbench may only report its own UI interactions. */
const WORKBENCH_ALLOWED_EVENTS: ReadonlySet<string> = new Set([
  "ui_page_viewed",
  "ui_verdict_clicked",
  "ui_dag_node_selected",
  "ui_layout_customized",
]);

/** What the control plane did to a run, and when it last pruned: it reads some of these back to decide by. */
const CONTROL_PLANE_EVENTS: ReadonlySet<FactoryEventType> = new Set([
  "run_claimed",
  "run_passed",
  "run_failed",
  "run_rejected",
  "run_dead_lettered",
  "run_transitioned",
  "run_reset",
  "run_cancel_requested",
  "run_cancelled",
  "run_terminated",
  "run_timed_out",
  "run_attempt_closed",
  "run_history_pruned",
]);

const DEFAULT_LOG_LIMIT = 50;

/** A whole-number limit such as `?limit=`: rounded down, and anything not positive and finite gives the default. */
const positiveWholeNumber = (raw: string | number | undefined, fallback: number): number => {
  if (raw === undefined) return fallback;
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

export const eventSchema = useCase({
  ...contract.eventSchema,
  deps: [],
  run: () => Effect.succeed({ schema: buildInstrumentationJsonSchema() }),
});

export const eventLog = useCase({
  ...contract.eventLog,
  deps: ["instrumentation"],
  run: (deps, input) =>
    Effect.gen(function* () {
      const page = yield* deps.instrumentation.listEventsKeyset({
        ...(input.eventType ? { eventType: input.eventType } : {}),
        ...(input.runId ? { runId: input.runId } : {}),
        ...(input.factoryId ? { factoryId: input.factoryId } : {}),
        ...(input.workerId ? { workerId: input.workerId } : {}),
        ...(input.cursor ? { cursor: input.cursor } : {}),
        limit: positiveWholeNumber(input.limit, DEFAULT_LOG_LIMIT),
      });
      const countsByType = yield* deps.instrumentation.countsByType();
      return { ...page, countsByType };
    }),
});

export const ingestEvent = useCase({
  ...contract.ingestEvent,
  // Who is calling decides which sources it may claim, so the transport fills it in.
  input: Schema.Struct({ ...contract.ingestEvent.input.fields, caller: CallerSchema }),
  deps: ["instrumentation"],
  run: (deps, { caller, ...evt }) =>
    Effect.gen(function* () {
      if (evt.source === "control-plane" || CONTROL_PLANE_EVENTS.has(evt.eventType)) {
        return yield* new ControlPlaneError({
          code: "unauthorized",
          message: "External callers cannot ingest control-plane events",
        });
      }
      if ((evt.source === "studio-worker" || evt.source === "cli") && !mayActAsWorker(caller)) {
        return yield* new ControlPlaneError({ code: "unauthorized", message: "Missing or invalid worker Bearer token" });
      }
      if (evt.source === "workbench" && !WORKBENCH_ALLOWED_EVENTS.has(evt.eventType)) {
        return yield* new ControlPlaneError({
          code: "unauthorized",
          message: `Workbench event source may only emit ui_* events (got "${evt.eventType}")`,
        });
      }
      const saved = yield* deps.instrumentation.ingest(evt);
      return { ok: true as const, eventId: saved.eventId };
    }),
});

export const eventUseCases = [eventSchema, eventLog, ingestEvent] as const;
