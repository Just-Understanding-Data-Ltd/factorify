import { DatabaseSync } from "node:sqlite";
import { getTableColumns, getTableName } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-sqlite";
import { getTableConfig, type SQLiteTable } from "drizzle-orm/sqlite-core";
import { Effect, Exit } from "effect";
import { describe, expect, it } from "vitest";
import { makeFactoryEventLog } from "./factory-event-log";
import { makeFactoryEventEnvelope } from "./instrumentation";
import { isEmbeddingVector, makeRunEnrichments } from "./run-enrichments";
import { factoryEvents, runEnrichments } from "./schema.control-plane";
import { createFactoryEventsFactory, createRunEnrichmentsFactory } from "./testing";

// The tables are created from their Drizzle definitions; drizzle-parity.test.ts in the application
// package proves those match the control plane's live DDL.
const createTable = (raw: DatabaseSync, table: SQLiteTable): void => {
  const columns = Object.values(getTableColumns(table)).map((column) => {
    const dflt = typeof column.default === "string" ? ` DEFAULT '${column.default}'` : "";
    const constraint = column.primary ? " PRIMARY KEY" : column.notNull ? " NOT NULL" : "";
    return `${column.name} ${column.getSQLType()}${constraint}${dflt}`;
  });
  const uniques = getTableConfig(table).uniqueConstraints.map(
    (unique) => `UNIQUE(${unique.columns.map((column) => column.name).join(", ")})`,
  );
  raw.exec(`CREATE TABLE ${getTableName(table)} (${[...columns, ...uniques].join(", ")})`);
};

const openDb = () => {
  const raw = new DatabaseSync(":memory:");
  createTable(raw, runEnrichments);
  createTable(raw, factoryEvents);
  return drizzle({ client: raw });
};

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

describe("run enrichments", () => {
  it("caches by run, enricher, artifact and schema version, overwriting only the supplied fields", async () => {
    const db = openDb();
    const enrichments = makeRunEnrichments(db);
    const first = await run(
      enrichments.upsertForRun({
        runId: "r1",
        factoryId: "f1",
        input: { enricherId: "e1", artifactSha256: "abc", transcriptText: "hello", tags: ["a"], embeddingVector: [1, 0] },
      }),
    );
    expect(first.cached).toBe(false);
    expect(first.id).toMatch(/^enr_/);

    const second = await run(
      enrichments.upsertForRun({ runId: "r1", factoryId: "f1", input: { enricherId: "e1", artifactSha256: "abc", itemsJson: '[{"x":1}]' } }),
    );
    expect(second).toEqual({ id: first.id, cached: true });

    const [row, ...rest] = await run(enrichments.listForRun("r1"));
    expect(rest).toEqual([]);
    expect(row).toMatchObject({
      id: first.id,
      schema_version: "1.0.0",
      transcript_text: "hello",
      tags_json: '["a"]',
      items_json: '[{"x":1}]',
      features_json: "{}",
      embedding_model: null,
      embedding_json: "[1,0]",
    });

    const otherVersion = await run(
      enrichments.upsertForRun({ runId: "r1", factoryId: "f1", input: { enricherId: "e1", artifactSha256: "abc", schemaVersion: "2.0.0" } }),
    );
    expect(otherVersion.cached).toBe(false);
    expect(await run(enrichments.listForRun("r1"))).toHaveLength(2);
  });

  it("lists a run's enrichments most recently updated first", async () => {
    const db = openDb();
    await db
      .insert(runEnrichments)
      .values([
        createRunEnrichmentsFactory({ id: "old", run_id: "r1", updated_at: "2026-01-01T00:00:00.000Z" }),
        createRunEnrichmentsFactory({ id: "new", run_id: "r1", updated_at: "2026-02-01T00:00:00.000Z" }),
        createRunEnrichmentsFactory({ id: "other", run_id: "r2", updated_at: "2026-03-01T00:00:00.000Z" }),
      ]);
    expect((await run(makeRunEnrichments(db).listForRun("r1"))).map((row) => row.id)).toEqual(["new", "old"]);
  });

  it("searches only the factory's valid stored embeddings, of the query's model when it names one", async () => {
    const db = openDb();
    const stored = (id: string, embedding_json: string | null, overrides: { factory_id?: string; embedding_model?: string } = {}) =>
      createRunEnrichmentsFactory({
        id,
        run_id: id,
        enricher_id: "e1",
        factory_id: overrides.factory_id ?? "f1",
        embedding_model: overrides.embedding_model ?? "m1",
        embedding_json,
      });
    await db
      .insert(runEnrichments)
      .values([
        stored("close", "[1,0]"),
        stored("closeOtherModel", "[0.99,0.01]", { embedding_model: "m2" }),
        stored("far", "[0,1]"),
        stored("otherFactory", "[1,0]", { factory_id: "f2" }),
        stored("badJson", "[1,"),
        stored("notNumbers", '["1","0"]'),
        stored("empty", "[]"),
        stored("object", '{"0":1}'),
        stored("overflow", "[1e999,0]"),
        stored("noEmbedding", null),
      ]);
    const enrichments = makeRunEnrichments(db);

    const anyModel = await run(enrichments.findSimilarInFactory("f1", { embeddingVector: [1, 0], threshold: 0.5 }));
    expect(anyModel.map((match) => match.runId)).toEqual(["close", "closeOtherModel"]);

    const oneModel = await run(enrichments.findSimilarInFactory("f1", { embeddingVector: [1, 0], embeddingModel: "m1", threshold: 0.5 }));
    expect(oneModel).toEqual([{ runId: "close", enricherId: "e1", similarity: 1 }]);

    const excluded = await run(
      enrichments.findSimilarInFactory("f1", { embeddingVector: [1, 0], threshold: 0.5, excludeRunId: "close" }),
    );
    expect(excluded.map((match) => match.runId)).toEqual(["closeOtherModel"]);
  });

  it("accepts 1 to 4096 finite numbers as an embedding", () => {
    expect(isEmbeddingVector([0.5])).toBe(true);
    expect(isEmbeddingVector(Array.from({ length: 4096 }, () => 1))).toBe(true);
    expect(isEmbeddingVector([])).toBe(false);
    expect(isEmbeddingVector(Array.from({ length: 4097 }, () => 1))).toBe(false);
    expect(isEmbeddingVector([1, Number.NaN])).toBe(false);
    expect(isEmbeddingVector([Number.POSITIVE_INFINITY])).toBe(false);
  });
});

describe("factory event log", () => {
  const envelope = (overrides: { readonly occurredAt?: string; readonly runId?: string } = {}) =>
    makeFactoryEventEnvelope({ eventType: "run_created", actor: "test", payload: { n: 1 }, ...overrides });

  it("appends an event once: a repeated event id is not written again", async () => {
    const db = openDb();
    const log = makeFactoryEventLog(db);
    const evt = envelope({ runId: "r1", occurredAt: "2026-01-01T00:00:00.000Z" });
    const first = await run(log.record(evt));
    expect(first).toEqual({ event: evt, inserted: true });
    const again = await run(log.record({ ...evt, actor: "someone-else" }));
    expect(again.inserted).toBe(false);

    const { events } = await run(log.list({}));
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
  });

  it("stores now instead of a timestamp that is not a date or is more than five minutes ahead", async () => {
    const log = makeFactoryEventLog(openDb());
    const before = Date.now();
    const future = await run(log.record(envelope({ occurredAt: new Date(before + 10 * 60_000).toISOString() })));
    const invalid = await run(log.record(envelope({ occurredAt: "not a date" })));
    for (const { event } of [future, invalid]) {
      expect(Date.parse(event.occurredAt)).toBeGreaterThanOrEqual(before);
      expect(Date.parse(event.occurredAt)).toBeLessThanOrEqual(Date.now());
    }
    const nearFuture = new Date(before + 60_000).toISOString();
    expect((await run(log.record(envelope({ occurredAt: nearFuture })))).event.occurredAt).toBe(nearFuture);
    expect((await run(log.record(envelope({ occurredAt: "2026-01-01T00:00:00Z" })))).event.occurredAt).toBe(
      "2026-01-01T00:00:00.000Z",
    );
  });

  it("pages newest first by keyset and filters by type, run, factory and worker", async () => {
    const db = openDb();
    await db.insert(factoryEvents).values([
      createFactoryEventsFactory({ event_id: "a", occurred_at: "2026-01-01T00:00:00.000Z", event_type: "run_created", run_id: "r1" }),
      createFactoryEventsFactory({ event_id: "b", occurred_at: "2026-01-02T00:00:00.000Z", event_type: "run_claimed", run_id: "r1" }),
      createFactoryEventsFactory({ event_id: "c", occurred_at: "2026-01-02T00:00:00.000Z", event_type: "run_claimed", worker_id: "w1" }),
      createFactoryEventsFactory({ event_id: "d", occurred_at: "2026-01-03T00:00:00.000Z", event_type: "run_passed", factory_id: "f1" }),
    ]);
    const log = makeFactoryEventLog(db);
    const ids = (page: { readonly events: ReadonlyArray<{ readonly event_id: string }> }) =>
      page.events.map((event) => event.event_id);

    const first = await run(log.list({ limit: 2 }));
    expect(ids(first)).toEqual(["d", "c"]);
    expect(first.hasMore).toBe(true);
    const second = await run(log.list({ limit: 2, before: { occurredAt: "2026-01-02T00:00:00.000Z", eventId: "c" } }));
    expect(ids(second)).toEqual(["b", "a"]);
    expect(second.hasMore).toBe(false);

    expect(ids(await run(log.list({ eventType: "run_claimed" })))).toEqual(["c", "b"]);
    expect(ids(await run(log.list({ runId: "r1" })))).toEqual(["b", "a"]);
    expect(ids(await run(log.list({ factoryId: "f1" })))).toEqual(["d"]);
    expect(ids(await run(log.list({ workerId: "w1" })))).toEqual(["c"]);
    expect(ids(await run(log.list({ limit: 0 })))).toEqual(["d"]);
  });

  it("counts events per type, most frequent first", async () => {
    const db = openDb();
    await db.insert(factoryEvents).values([
      createFactoryEventsFactory({ event_type: "run_created" }),
      createFactoryEventsFactory({ event_type: "run_claimed" }),
      createFactoryEventsFactory({ event_type: "run_claimed" }),
    ]);
    expect(await run(makeFactoryEventLog(db).countsByType())).toEqual([
      { event_type: "run_claimed", cnt: 2 },
      { event_type: "run_created", cnt: 1 },
    ]);
  });

  it("reports a database failure as a db_error", async () => {
    const raw = new DatabaseSync(":memory:");
    const exit = await Effect.runPromiseExit(makeFactoryEventLog(drizzle({ client: raw })).countsByType());
    expect(Exit.isFailure(exit)).toBe(true);
    expect(JSON.stringify(exit)).toContain('"code":"db_error"');
  });
});
