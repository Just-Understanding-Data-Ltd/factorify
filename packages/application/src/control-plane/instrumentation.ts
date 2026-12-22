/**
 * Instrumentation: every recorded event is appended to the factory-runs event log and, when it is
 * new, announced on the event bus, so live subscribers see exactly what the log holds.
 */
import { Effect } from "effect";
import {
  makeFactoryEventEnvelope,
  makeFactoryEventLog,
  type FactoryEvent,
  type FactoryEventEnvelope,
} from "@factorify/factory-runs";
import type { EventBus } from "./adapters";
import { encodeKeysetCursor, readKeysetCursor } from "./db/keyset";
import type { SqliteDb } from "./db/sqlite";
import type { ControlPlaneError } from "./schemas";
import { fromDomainError } from "./use-case";

// The event contract, for adapters that publish it (the OpenAPI spec and the docs pages).
export {
  buildInstrumentationJsonSchema,
  FactoryEventEnvelopeSchema,
  INSTRUMENTATION_SCHEMA_VERSION,
} from "@factorify/factory-runs";

export const makeInstrumentation = (db: SqliteDb, bus: EventBus) => {
  const eventLog = makeFactoryEventLog(db.orm);

  /**
   * Announce an event the log already holds to live subscribers. A run status transition (its
   * payload names toStatus) is also announced as one run.status event, which is what the workbench
   * listens for, whichever path ended or moved the run: completion, cancel, terminate, timeout,
   * approval, wake or reset.
   */
  const announce = (event: FactoryEventEnvelope): void => {
    const toStatus = event.payload["toStatus"];
    if (event.runId !== undefined && typeof toStatus === "string") {
      bus.emit("run.status", {
        runId: event.runId,
        status: toStatus,
        fromStatus: event.payload["fromStatus"] ?? null,
        eventType: event.eventType,
      });
    }
    bus.emit(event.eventType, {
      eventId: event.eventId,
      schemaVersion: event.schemaVersion,
      source: event.source,
      actor: event.actor,
      runId: event.runId ?? null,
      factoryId: event.factoryId ?? null,
      queueId: event.queueId ?? null,
      stageId: event.stageId ?? null,
      workerId: event.workerId ?? null,
      ...event.payload,
    });
  };

  const record = (evt: FactoryEventEnvelope): Effect.Effect<FactoryEventEnvelope, ControlPlaneError> =>
    eventLog.record(evt).pipe(
      Effect.mapError(fromDomainError),
      Effect.map(({ event, inserted }) => {
        if (inserted) announce(event);
        return event;
      }),
    );

  return {
    emit: (input: Parameters<typeof makeFactoryEventEnvelope>[0]) => record(makeFactoryEventEnvelope(input)),

    ingest: record,

    /**
     * Announce an event recorded inside a domain transaction (a run transition's event), once that
     * transaction has committed.
     */
    announce,

    listEventsKeyset: (params: {
      readonly eventTypes?: ReadonlyArray<string>;
      readonly runId?: string;
      readonly factoryId?: string;
      readonly workerId?: string;
      readonly cursor?: string;
      readonly limit?: number;
    }): Effect.Effect<
      { readonly events: ReadonlyArray<FactoryEvent>; readonly nextCursor: string | null; readonly hasMore: boolean },
      ControlPlaneError
    > =>
      Effect.gen(function* () {
        const { cursor, ...filter } = params;
        const after = yield* readKeysetCursor(cursor, "Invalid keyset pagination cursor");
        const { events, hasMore } = yield* eventLog
          .list({ ...filter, ...(after ? { before: { occurredAt: after.createdAt, eventId: after.id } } : {}) })
          .pipe(Effect.mapError(fromDomainError));
        const last = events.at(-1);
        return {
          events,
          hasMore,
          nextCursor: hasMore && last ? encodeKeysetCursor(last.occurred_at, last.event_id) : null,
        };
      }),

    countsByType: () => eventLog.countsByType().pipe(Effect.mapError(fromDomainError)),
  };
};

export type Instrumentation = ReturnType<typeof makeInstrumentation>;
