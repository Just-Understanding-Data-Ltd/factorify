import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { openTestDb } from "@factorify/testing/testing";
import { makeFactoryEventLog } from "./factory-event-log";
import { makeFactoryEventEnvelope } from "./instrumentation";
import { makeRunEnrichments } from "./run-enrichments";
import { factoryEvents, runEnrichments } from "./schema";
import { createFactoryEventsFactory, createRunEnrichmentsFactory } from "./testing";

const openDb = () => openTestDb(runEnrichments, factoryEvents).db;

describe("run enrichments", () => {
  it.effect("caches by run, enricher, artifact and schema version, overwriting only the supplied fields", () => Effect.gen(function* () {
    const db = openDb();
    const enrichments = makeRunEnrichments(db);
    const first = yield* enrichments.upsertForRun({
      runId: "r1",
      factoryId: "f1",
      input: { enricherId: "e1", artifactSha256: "abc", transcriptText: "hello", tags: ["a"] },
    });
    expect(first.cached).toBe(false);
    expect(first.id).toMatch(/^enr_/);

    const second = yield* enrichments.upsertForRun({ runId: "r1", factoryId: "f1", input: { enricherId: "e1", artifactSha256: "abc", itemsJson: '[{"x":1}]' } });
    expect(second).toEqual({ id: first.id, cached: true });

    const [row, ...rest] = yield* enrichments.listForRun("r1");
    expect(rest).toEqual([]);
    expect(row).toMatchObject({
      id: first.id,
      schema_version: "1.0.0",
      transcript_text: "hello",
      tags_json: '["a"]',
      items_json: '[{"x":1}]',
      features_json: "{}",
    });

    const otherVersion = yield* enrichments.upsertForRun({ runId: "r1", factoryId: "f1", input: { enricherId: "e1", artifactSha256: "abc", schemaVersion: "2.0.0" } });
    expect(otherVersion.cached).toBe(false);
    expect(yield* enrichments.listForRun("r1")).toHaveLength(2);
  }));

  it.effect("lists a run's enrichments most recently updated first", () => Effect.gen(function* () {
    const db = openDb();
    yield* Effect.promise(() => db
      .insert(runEnrichments)
      .values([
        createRunEnrichmentsFactory({ id: "old", run_id: "r1", updated_at: "2026-01-01T00:00:00.000Z" }),
        createRunEnrichmentsFactory({ id: "new", run_id: "r1", updated_at: "2026-02-01T00:00:00.000Z" }),
        createRunEnrichmentsFactory({ id: "other", run_id: "r2", updated_at: "2026-03-01T00:00:00.000Z" }),
      ]));
    expect((yield* makeRunEnrichments(db).listForRun("r1")).map((row) => row.id)).toEqual(["new", "old"]);
  }));
});

describe("factory event log", () => {
  const envelope = (overrides: { readonly occurredAt?: string; readonly runId?: string } = {}) =>
    makeFactoryEventEnvelope({ eventType: "run_created", actor: "test", payload: { n: 1 }, ...overrides });

  it.effect("appends an event once: a repeated event id is not written again", () => Effect.gen(function* () {
    const db = openDb();
    const log = makeFactoryEventLog(db);
    const evt = envelope({ runId: "r1", occurredAt: "2026-01-01T00:00:00.000Z" });
    const first = yield* log.record(evt);
    expect(first).toEqual({ event: evt, inserted: true });
    const again = yield* log.record({ ...evt, actor: "someone-else" });
    expect(again.inserted).toBe(false);

    const { events } = yield* log.list({});
    expect(events).toEqual([
      {
        event_id: evt.eventId,
        schema_version: "1.0.0",
        event_type: "run_created",
        occurred_at: "2026-01-01T00:00:00.000Z",
        source: "control-plane",
        actor: "test",
        trace_id: evt.traceId,
        run_id: "r1",
        factory_id: null,
        queue_id: null,
        stage_id: null,
        worker_id: null,
        session_id: null,
        payload_json: '{"n":1}',
      },
    ]);
  }));

  it.effect("stores now instead of a timestamp that is not a date or is more than five minutes ahead", () => Effect.gen(function* () {
    const log = makeFactoryEventLog(openDb());
    const before = Date.now();
    const future = yield* log.record(envelope({ occurredAt: new Date(before + 10 * 60_000).toISOString() }));
    const invalid = yield* log.record(envelope({ occurredAt: "not a date" }));
    for (const { event } of [future, invalid]) {
      expect(Date.parse(event.occurredAt)).toBeGreaterThanOrEqual(before);
      expect(Date.parse(event.occurredAt)).toBeLessThanOrEqual(Date.now());
    }
    const nearFuture = new Date(before + 60_000).toISOString();
    expect((yield* log.record(envelope({ occurredAt: nearFuture }))).event.occurredAt).toBe(nearFuture);
    expect((yield* log.record(envelope({ occurredAt: "2026-01-01T00:00:00Z" }))).event.occurredAt).toBe(
      "2026-01-01T00:00:00.000Z",
    );
  }));

  it.effect("pages newest first by keyset and filters by type, run, factory and worker", () => Effect.gen(function* () {
    const db = openDb();
    yield* Effect.promise(() => db.insert(factoryEvents).values([
      createFactoryEventsFactory({ event_id: "a", occurred_at: "2026-01-01T00:00:00.000Z", event_type: "run_created", run_id: "r1" }),
      createFactoryEventsFactory({ event_id: "b", occurred_at: "2026-01-02T00:00:00.000Z", event_type: "run_claimed", run_id: "r1" }),
      createFactoryEventsFactory({ event_id: "c", occurred_at: "2026-01-02T00:00:00.000Z", event_type: "run_claimed", worker_id: "w1" }),
      createFactoryEventsFactory({ event_id: "d", occurred_at: "2026-01-03T00:00:00.000Z", event_type: "run_passed", factory_id: "f1" }),
    ]));
    const log = makeFactoryEventLog(db);
    const ids = (page: { readonly events: ReadonlyArray<{ readonly event_id: string }> }) =>
      page.events.map((event) => event.event_id);

    const first = yield* log.list({ limit: 2 });
    expect(ids(first)).toEqual(["d", "c"]);
    expect(first.hasMore).toBe(true);
    const second = yield* log.list({ limit: 2, before: { occurredAt: "2026-01-02T00:00:00.000Z", eventId: "c" } });
    expect(ids(second)).toEqual(["b", "a"]);
    expect(second.hasMore).toBe(false);

    expect(ids(yield* log.list({ eventTypes: ["run_claimed"] }))).toEqual(["c", "b"]);
    expect(ids(yield* log.list({ eventTypes: ["run_created", "run_passed"] }))).toEqual(["d", "a"]);
    expect(ids(yield* log.list({ runId: "r1" }))).toEqual(["b", "a"]);
    expect(ids(yield* log.list({ factoryId: "f1" }))).toEqual(["d"]);
    expect(ids(yield* log.list({ workerId: "w1" }))).toEqual(["c"]);
    expect(ids(yield* log.list({ limit: 0 }))).toEqual(["d"]);
  }));

  it.effect("reports a database failure as a db_error", () => Effect.gen(function* () {
    const exit = yield* Effect.exit(makeFactoryEventLog(openTestDb().db).list({}));
    expect(Exit.isFailure(exit)).toBe(true);
    expect(JSON.stringify(exit)).toContain('"code":"db_error"');
  }));
});
