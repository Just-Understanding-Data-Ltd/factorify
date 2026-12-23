/**
 * The instrumentation event log on the control-plane SQLite database: append-only (triggers in the
 * DDL reject UPDATE and DELETE), one row per event id, read back newest first by keyset paging.
 * Announcing a recorded event is the caller's job; `record` says whether the event was new.
 */
import { and, count, desc, eq, inArray, isNotNull, lte, sql } from "drizzle-orm";
import { Effect } from "effect";
import { attempt, type ControlPlaneError, type ControlPlaneSqlite } from "@factorify/runtime";
import type { FactoryEventEnvelope } from "./instrumentation-schema";
import { factoryEvents } from "./schema";

export type FactoryEvent = typeof factoryEvents.$inferSelect;

/** Where a page of events ends: the last event's occurred_at and event_id. */
interface FactoryEventPosition {
  readonly occurredAt: string;
  readonly eventId: string;
}

interface FactoryEventFilter {
  /** Events of any of these types; of every type when absent. */
  readonly eventTypes?: ReadonlyArray<string> | undefined;
  readonly runId?: string | undefined;
  readonly factoryId?: string | undefined;
  readonly workerId?: string | undefined;
  /** Only events that occurred at this time or earlier. */
  readonly upTo?: string | undefined;
  /** Only events strictly older than this position. */
  readonly before?: FactoryEventPosition | undefined;
  readonly limit?: number | undefined;
}

/** How far ahead of the control plane's clock the clock of whoever reports something may be. */
export const MAX_CLOCK_SKEW_MS = 5 * 60_000;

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

/** Where every copy of the database is that was sent to R2, by what the log says: of this one, and of any that was imported into it. */
export const keysOfBackups = (db: ControlPlaneSqlite): ReadonlySet<string> => {
  const key = sql`json_extract(${factoryEvents.payload_json}, '$.r2Key')`.mapWith(String);
  return new Set(
    db
      .select({ key })
      .from(factoryEvents)
      .where(and(eq(factoryEvents.event_type, "backup_completed"), isNotNull(key)))
      .all()
      .map((row) => row.key),
  );
};

/** The event log service on the control-plane database. */
export const makeFactoryEventLog = (db: ControlPlaneSqlite) => ({
  /**
   * Append an event, with its occurred_at sanitised. An event id already in the log is left as it
   * was: `inserted` is false and nothing is written.
   */
  record: (
    evt: FactoryEventEnvelope,
  ): Effect.Effect<{ readonly event: FactoryEventEnvelope; readonly inserted: boolean }, ControlPlaneError> =>
    attempt("tx", () => appendFactoryEvent(db, evt)),

  /** One page of matching events, newest first, and whether older ones remain. */
  list: (
    filter: FactoryEventFilter,
  ): Effect.Effect<{ readonly events: ReadonlyArray<FactoryEvent>; readonly hasMore: boolean }, ControlPlaneError> => {
    const limit = Math.max(1, filter.limit ?? 50);
    const { before } = filter;
    return attempt("all", () =>
      db
        .select()
        .from(factoryEvents)
        .where(
          and(
            filter.eventTypes ? inArray(factoryEvents.event_type, [...filter.eventTypes]) : undefined,
            filter.runId ? eq(factoryEvents.run_id, filter.runId) : undefined,
            filter.factoryId ? eq(factoryEvents.factory_id, filter.factoryId) : undefined,
            filter.workerId ? eq(factoryEvents.worker_id, filter.workerId) : undefined,
            filter.upTo ? lte(factoryEvents.occurred_at, filter.upTo) : undefined,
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
  countsByType: (): Effect.Effect<ReadonlyArray<{ readonly event_type: string; readonly cnt: number }>, ControlPlaneError> =>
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
