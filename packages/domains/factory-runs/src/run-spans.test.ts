import { DatabaseSync } from "node:sqlite";
import { getTableColumns, getTableName } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-sqlite";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeRunSpans, toOtlpExport, type RunSpan } from "./run-spans";
import { runSpans } from "./schema.control-plane";
import { createRunSpansFactory } from "./testing";

// The control plane creates this table with hand-written DDL that drizzle-parity.test.ts holds
// equal to the Drizzle definition, so a table built from the definition is the same table.
const createTable = (raw: DatabaseSync, table: SQLiteTable): void => {
  const columns = Object.values(getTableColumns(table)).map((column) => {
    const fallback = typeof column.default === "string" ? ` DEFAULT '${column.default}'` : "";
    const constraint = column.primary ? " PRIMARY KEY" : column.notNull ? " NOT NULL" : "";
    return `${column.name} ${column.getSQLType()}${constraint}${fallback}`;
  });
  raw.exec(`CREATE TABLE ${getTableName(table)} (${columns.join(", ")})`);
};

const setup = () => {
  const raw = new DatabaseSync(":memory:");
  createTable(raw, runSpans);
  const db = drizzle({ client: raw });
  return { db, spans: makeRunSpans(db) };
};

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

afterEach(() => {
  vi.useRealTimers();
});

describe("run spans", () => {
  it("records a completed stage as a span ending now that started its duration earlier", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-03-01T12:00:10.000Z"));
    const { spans } = setup();
    const span = await run(
      spans.record({
        runId: "run_a",
        stageId: "render",
        stageKind: "media",
        status: "ok",
        workerId: "w1",
        durationMs: 2500,
        costMillicents: 40,
        metadata: { providerId: "elevenlabs", rubricScore0to100: 91 },
      }),
    );
    expect(span).toMatchObject({
      run_id: "run_a",
      stage_id: "render",
      stage_kind: "media",
      status: "ok",
      worker_id: "w1",
      session_id: null,
      parent_span_id: null,
      started_at: "2026-03-01T12:00:07.500Z",
      ended_at: "2026-03-01T12:00:10.000Z",
      duration_ms: 2500,
      cost_millicents: 40,
      metadata_json: '{"providerId":"elevenlabs","rubricScore0to100":91}',
    });
    expect(span.id).toMatch(/^spn_/);
    expect(span.span_id).toMatch(/^[0-9a-f]{16}$/);
    expect(span.trace_id).toMatch(/^[0-9a-f]{32}$/);
  });

  it("starts a span with a negative duration when it ends, and defaults cost and metadata", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-03-01T12:00:00.000Z"));
    const { spans } = setup();
    const span = await run(spans.record({ runId: "run_a", stageId: "s", stageKind: "stage", status: "error", durationMs: -50 }));
    expect(span).toMatchObject({
      started_at: "2026-03-01T12:00:00.000Z",
      ended_at: "2026-03-01T12:00:00.000Z",
      duration_ms: -50,
      cost_millicents: 0,
      metadata_json: "{}",
    });
  });

  it("puts every span of a run in one trace, a trace per run, each span with its own id", async () => {
    const { spans } = setup();
    const base = { stageKind: "stage", status: "ok", durationMs: 1 };
    const a1 = await run(spans.record({ ...base, runId: "run_a", stageId: "one" }));
    const a2 = await run(spans.record({ ...base, runId: "run_a", stageId: "two" }));
    const b1 = await run(spans.record({ ...base, runId: "run_b", stageId: "one" }));
    expect(a1.trace_id).toBe(a2.trace_id);
    expect(b1.trace_id).not.toBe(a1.trace_id);
    expect(a1.span_id).not.toBe(a2.span_id);
  });

  it("lists a run's spans by start time, earliest first", async () => {
    const { db, spans } = setup();
    for (const [id, runId, startedAt] of [
      ["spn_2", "run_a", "2026-01-02T00:00:00.000Z"],
      ["spn_3", "run_a", "2026-01-03T00:00:00.000Z"],
      ["spn_1", "run_a", "2026-01-01T00:00:00.000Z"],
      ["spn_x", "run_b", "2025-12-31T00:00:00.000Z"],
    ] as const) {
      db.insert(runSpans).values(createRunSpansFactory({ id, run_id: runId, started_at: startedAt })).run();
    }
    expect((await run(spans.listForRun("run_a"))).map((s) => s.id)).toEqual(["spn_1", "spn_2", "spn_3"]);
    expect(await run(spans.listForRun("run_c"))).toEqual([]);
  });

  it("exports spans as OTLP: ok and passed succeed, a parent and worker appear only when set", () => {
    const span = (overrides: Partial<RunSpan>): RunSpan => ({
      id: "spn_1",
      trace_id: "t".repeat(32),
      span_id: "s".repeat(16),
      parent_span_id: null,
      stage_id: "render",
      stage_kind: "media",
      status: "ok",
      worker_id: null,
      session_id: null,
      started_at: "2026-01-01T00:00:00.000Z",
      ended_at: "2026-01-01T00:00:01.000Z",
      duration_ms: 1000,
      cost_millicents: 7,
      metadata_json: "{}",
      run_id: "run_a",
      ...overrides,
    });
    const exported = toOtlpExport("run_a", [
      span({}),
      span({ status: "passed", parent_span_id: "p".repeat(16), worker_id: "w1", ended_at: null }),
      span({ status: "error" }),
    ]);
    const [first, second, third] = exported.resourceSpans[0]?.scopeSpans[0]?.spans ?? [];
    expect(first).toMatchObject({
      traceId: "t".repeat(32),
      name: "render (media)",
      startTimeUnixNano: "1767225600000000000",
      endTimeUnixNano: "1767225601000000000",
      status: { code: 1 },
    });
    expect(first && "parentSpanId" in first).toBe(false);
    expect(first?.attributes.map((a) => a.key)).toEqual(["factorify.stage_id", "factorify.stage_kind", "factorify.cost_millicents"]);
    expect(second).toMatchObject({ parentSpanId: "p".repeat(16), status: { code: 1 }, endTimeUnixNano: "1767225600000000000" });
    expect(second?.attributes.map((a) => a.key)).toContain("factorify.worker_id");
    expect(third?.status).toEqual({ code: 2 });
  });
});
