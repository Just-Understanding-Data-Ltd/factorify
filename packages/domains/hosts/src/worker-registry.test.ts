import { DatabaseSync } from "node:sqlite";
import { eq, getTableColumns, getTableName } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-sqlite";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { workerHeartbeats, workers } from "./schema";
import { createWorkerHeartbeatsFactory, createWorkersFactory } from "./testing";
import { makeWorkerRegistry, markWorkerOffline, removeWorker, staleWorkerIds, workerStatus } from "./worker-registry";

// The control plane creates these tables with hand-written DDL that drizzle-parity.test.ts holds
// equal to the Drizzle definitions, so a table built from the definitions is the same table.
const createTable = (raw: DatabaseSync, table: SQLiteTable): void => {
  const columns = Object.values(getTableColumns(table)).map((column) => {
    const fallback =
      typeof column.default === "string"
        ? ` DEFAULT '${column.default}'`
        : typeof column.default === "number"
          ? ` DEFAULT ${column.default}`
          : "";
    const constraint = column.primary ? " PRIMARY KEY" : column.notNull ? " NOT NULL" : "";
    return `${column.name} ${column.getSQLType()}${constraint}${fallback}`;
  });
  raw.exec(`CREATE TABLE ${getTableName(table)} (${columns.join(", ")})`);
};

const setup = () => {
  const raw = new DatabaseSync(":memory:");
  createTable(raw, workers);
  createTable(raw, workerHeartbeats);
  const db = drizzle({ client: raw });
  return { db, registry: makeWorkerRegistry(db) };
};

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

const register = { workerId: "w1", hostSlug: "studio", name: "Studio 1", capabilities: ["video"] };

const minutesAgo = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();

describe("worker registry", () => {
  it("registers with defaults, and a repeat refreshes the worker without resetting its history", async () => {
    const { db, registry } = setup();
    await run(registry.register(register));
    const [first] = await run(registry.list());
    expect(first).toMatchObject({
      host_slug: "studio",
      status: "online",
      capabilities_json: '["video"]',
      max_concurrency: 2,
      in_flight: 0,
      cwnd: 1,
      version: "1.0.0",
    });

    db.update(workers).set({ status: "offline", in_flight: 3, cwnd: 5 }).where(eq(workers.worker_id, "w1")).run();
    await run(
      registry.register({ ...register, hostSlug: "studio-2", name: "Studio 2", capabilities: ["image"], maxConcurrency: 6, version: "2.0.0" }),
    );
    const [again] = await run(registry.list());
    expect(again).toMatchObject({
      host_slug: "studio-2",
      name: "Studio 2",
      status: "online",
      capabilities_json: '["image"]',
      max_concurrency: 6,
      version: "2.0.0",
      in_flight: 3,
      cwnd: 5,
      registered_at: first?.registered_at,
    });
  });

  it("a heartbeat brings an offline worker online, keeps a draining one draining and keeps omitted measurements", async () => {
    const { db, registry } = setup();
    await run(registry.register(register));
    await run(registry.heartbeat("w1", { inFlight: 1, cwnd: 3, rttEwmaMs: 40, ramFreeGb: 8, swapUsedMb: 10, diskFreeGb: 100 }));
    markWorkerOffline(db, "w1");

    expect(await run(registry.heartbeat("w1", { inFlight: 2 }))).toBe(true);
    expect((await run(registry.list()))[0]).toMatchObject({
      status: "online",
      in_flight: 2,
      cwnd: 3,
      rtt_ewma_ms: 40,
      ram_free_gb: 8,
      swap_used_mb: 10,
      disk_free_gb: 100,
    });

    expect(await run(registry.drain("w1"))).toBe(true);
    await run(registry.heartbeat("w1", { inFlight: 0 }));
    expect(workerStatus(db, "w1")).toBe("draining");

    // A sample without a cwnd records 1, whatever the worker last reported.
    const samples = db.select().from(workerHeartbeats).all();
    expect(samples.map((s) => s.cwnd).sort()).toEqual([1, 1, 3]);
  });

  it("keeps a drained worker drained when it only changes what it offers, until it starts again", async () => {
    const { db, registry } = setup();
    await run(registry.register(register));
    await run(registry.drain("w1"));
    await run(registry.register({ ...register, capabilities: ["video", "agent:codex"], refresh: true }));
    expect((await run(registry.list()))[0]).toMatchObject({ status: "draining", capabilities_json: '["video","agent:codex"]' });

    await run(registry.register(register));
    expect(workerStatus(db, "w1")).toBe("online");
    markWorkerOffline(db, "w1");
    await run(registry.register({ ...register, refresh: true }));
    expect(workerStatus(db, "w1")).toBe("online");
  });

  it("refuses a heartbeat or drain from an unknown worker and records nothing", async () => {
    const { db, registry } = setup();
    expect(await run(registry.heartbeat("ghost", { inFlight: 0 }))).toBe(false);
    expect(await run(registry.drain("ghost"))).toBe(false);
    expect(db.select().from(workerHeartbeats).all()).toEqual([]);
    expect(workerStatus(db, "ghost")).toBeUndefined();
  });

  it("keeps the newest 120 samples of the beating worker and leaves other workers' samples alone", async () => {
    const { db, registry } = setup();
    await run(registry.register(register));
    for (let i = 0; i < 125; i += 1) {
      db.insert(workerHeartbeats)
        .values(createWorkerHeartbeatsFactory({ id: `hb_w1_${i}`, worker_id: "w1", recorded_at: minutesAgo(200 - i) }))
        .run();
    }
    for (let i = 0; i < 3; i += 1) {
      db.insert(workerHeartbeats)
        .values(createWorkerHeartbeatsFactory({ id: `hb_w2_${i}`, worker_id: "w2", recorded_at: minutesAgo(500 - i) }))
        .run();
    }

    await run(registry.heartbeat("w1", { inFlight: 0 }));
    const kept = db.select().from(workerHeartbeats).where(eq(workerHeartbeats.worker_id, "w1")).all();
    expect(kept).toHaveLength(120);
    // The six oldest seeded samples went; the new one stayed.
    expect(kept.some((s) => s.id === "hb_w1_5")).toBe(false);
    expect(kept.some((s) => s.id === "hb_w1_6")).toBe(true);
    expect(db.select().from(workerHeartbeats).where(eq(workerHeartbeats.worker_id, "w2")).all()).toHaveLength(3);
  });

  it("charts the newest 60 samples across workers, oldest first", async () => {
    const { db, registry } = setup();
    for (let i = 0; i < 65; i += 1) {
      db.insert(workerHeartbeats)
        .values(createWorkerHeartbeatsFactory({ id: `hb_${i}`, worker_id: i % 2 ? "w1" : "w2", recorded_at: minutesAgo(100 - i) }))
        .run();
    }
    const history = await run(registry.heartbeatHistory());
    expect(history).toHaveLength(60);
    expect(history[0]?.id).toBe("hb_5");
    expect(history.at(-1)?.id).toBe("hb_64");
  });

  it("lists workers by status, then host, then id", async () => {
    const { db, registry } = setup();
    for (const [worker_id, host_slug, status] of [
      ["w3", "b", "online"],
      ["w2", "a", "online"],
      ["w1", "a", "online"],
      ["w0", "a", "draining"],
    ] as const) {
      db.insert(workers).values(createWorkersFactory({ worker_id, host_slug, status })).run();
    }
    expect((await run(registry.list())).map((w) => w.worker_id)).toEqual(["w0", "w1", "w2", "w3"]);
  });

  it("finds live workers whose last beat is older than the cutoff, and removes a worker with its samples", async () => {
    const { db, registry } = setup();
    const rows = [
      ["stale-online", "online", minutesAgo(10)],
      ["stale-draining", "draining", minutesAgo(10)],
      ["stale-offline", "offline", minutesAgo(10)],
      ["fresh", "online", minutesAgo(0)],
    ] as const;
    for (const [worker_id, status, last_heartbeat_at] of rows) {
      db.insert(workers).values(createWorkersFactory({ worker_id, status, last_heartbeat_at })).run();
      db.insert(workerHeartbeats).values(createWorkerHeartbeatsFactory({ worker_id })).run();
    }
    expect([...staleWorkerIds(db, minutesAgo(5))].sort()).toEqual(["stale-draining", "stale-online"]);

    removeWorker(db, "stale-online");
    expect((await run(registry.list())).map((w) => w.worker_id).sort()).toEqual(["fresh", "stale-draining", "stale-offline"]);
    expect(db.select().from(workerHeartbeats).all().map((s) => s.worker_id).sort()).toEqual([
      "fresh",
      "stale-draining",
      "stale-offline",
    ]);
  });
});
