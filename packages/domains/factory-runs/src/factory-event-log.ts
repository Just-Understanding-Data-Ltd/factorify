/**
 * The instrumentation event log on the control-plane SQLite database: append-only (triggers in the
 * DDL reject UPDATE and DELETE), one row per event id, read back newest first by keyset paging.
 * Announcing a recorded event is the caller's job; `record` says whether the event was new.
 */
import { and, count, desc, eq, sql } from "drizzle-orm";
import { Data, Effect } from "effect";
import { describeSqliteFailure, type ControlPlaneSqlite } from "@tx-agent-kit/runtime";
import type { FactoryEventEnvelope } from "./instrumentation-schema";
import { factoryEvents } from "./schema.control-plane";

export type FactoryEvent = typeof factoryEvents.$inferSelect;

export class FactoryEventLogError extends Data.TaggedError("FactoryEventLogError")<{
  readonly code: "conflict" | "db_error";
  readonly message: string;
}> {}

/** Where a page of events ends: the last event's occurred_at and event_id. */
export interface FactoryEventPosition {
  readonly occurredAt: string;
  readonly eventId: string;
}

export interface FactoryEventFilter {
  readonly eventType?: string | undefined;
  readonly runId?: string | undefined;
  readonly factoryId?: string | undefined;
  readonly workerId?: string | undefined;
  /** Only events strictly older than this position. */
  readonly before?: FactoryEventPosition | undefined;
  /** Page size, clamped to 1..200; 50 when absent. */
  readonly limit?: number | undefined;
}

/** How far ahead of the control plane's clock an event's timestamp may be. */
const MAX_CLOCK_SKEW_MS = 5 * 60_000;

/**
 * An event's occurred_at as stored: normalised to ISO-8601, or now when it is not a date or lies
 * more than five minutes in the future, so a spoofed timestamp cannot pin an event to the top of
 * the log.
 */
const sanitizeOccurredAt = (raw: string, now: number): string => {
  const parsed = Date.parse(raw);
  return !Number.isFinite(parsed) || parsed > now + MAX_CLOCK_SKEW_MS
    ? new Date(now).toISOString()
    : new Date(parsed).toISOString();
};

const attempt = <A>(op: string, body: () => A): Effect.Effect<A, FactoryEventLogError> =>
  Effect.try({
    try: body,
    catch: (err) => new FactoryEventLogError(describeSqliteFailure(op, err instanceof Error ? err : String(err))),
  });

/**
 * Append an event inside the caller's transaction, with its occurred_at sanitised. An event id
 * already in the log is left as it was: `inserted` is false and nothing is written. The run state
 * machine records each transition's event this way, in the transition's own transaction.
 */
export const appendFactoryEvent = (
  db: ControlPlaneSqlite,
  evt: FactoryEventEnvelope,
): { readonly event: FactoryEventEnvelope; readonly inserted: boolean } => {
  const occurredAt = sanitizeOccurredAt(evt.occurredAt, Date.now());
  const event = occurredAt === evt.occurredAt ? evt : { ...evt, occurredAt };
  const result = db
    .insert(factoryEvents)
    .values({
      event_id: event.eventId,
      schema_version: event.schemaVersion,
      event_type: event.eventType,
      occurred_at: event.occurredAt,
      source: event.source,
      actor: event.actor,
      trace_id: event.traceId ?? null,
      run_id: event.runId ?? null,
      factory_id: event.factoryId ?? null,
      queue_id: event.queueId ?? null,
      stage_id: event.stageId ?? null,
      worker_id: event.workerId ?? null,
      session_id: event.sessionId ?? null,
      payload_json: JSON.stringify(event.payload),
    })
    .onConflictDoNothing()
    .run();
  return { event, inserted: Number(result.changes) > 0 };
};

/** The event log service on the control-plane database. */
export const makeFactoryEventLog = (db: ControlPlaneSqlite) => ({
  /**
   * Append an event, with its occurred_at sanitised. An event id already in the log is left as it
   * was: `inserted` is false and nothing is written.
   */
  record: (
    evt: FactoryEventEnvelope,
  ): Effect.Effect<{ readonly event: FactoryEventEnvelope; readonly inserted: boolean }, FactoryEventLogError> =>
    attempt("tx", () => appendFactoryEvent(db, evt)),

  /** One page of matching events, newest first, and whether older ones remain. */
  list: (
    filter: FactoryEventFilter,
  ): Effect.Effect<{ readonly events: ReadonlyArray<FactoryEvent>; readonly hasMore: boolean }, FactoryEventLogError> => {
    const limit = Math.max(1, Math.min(200, filter.limit ?? 50));
    const { before } = filter;
    return attempt("all", () =>
      db
        .select()
        .from(factoryEvents)
        .where(
          and(
            filter.eventType ? eq(factoryEvents.event_type, filter.eventType) : undefined,
            filter.runId ? eq(factoryEvents.run_id, filter.runId) : undefined,
            filter.factoryId ? eq(factoryEvents.factory_id, filter.factoryId) : undefined,
            filter.workerId ? eq(factoryEvents.worker_id, filter.workerId) : undefined,
            before
              ? sql`(${factoryEvents.occurred_at}, ${factoryEvents.event_id}) < (${before.occurredAt}, ${before.eventId})`
              : undefined,
          ),
        )
        .orderBy(desc(factoryEvents.occurred_at), desc(factoryEvents.event_id))
        .limit(limit + 1)
        .all(),
    ).pipe(Effect.map((rows) => ({ events: rows.slice(0, limit), hasMore: rows.length > limit })));
  },

  /** The 20 most frequent event types with their counts, most frequent first. */
  countsByType: (): Effect.Effect<ReadonlyArray<{ readonly event_type: string; readonly cnt: number }>, FactoryEventLogError> =>
    attempt("all", () =>
      db
        .select({ event_type: factoryEvents.event_type, cnt: count() })
        .from(factoryEvents)
        .groupBy(factoryEvents.event_type)
        .orderBy(desc(count()))
        .limit(20)
        .all(),
    ),
});

export type FactoryEventLog = ReturnType<typeof makeFactoryEventLog>;
