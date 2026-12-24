import { describe, expect, it } from "@effect/vitest";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { minutesAgo, openTestDb } from "@factorify/testing/testing";
import { workers } from "./schema";
import { createWorkersFactory } from "./testing";
import { makeWorkerRegistry, markWorkerOffline, removeWorker, staleWorkerIds } from "./worker-registry";

const setup = () => {
  const { db } = openTestDb(workers);
  const statusOf = (id: string) => db.select({ status: workers.status }).from(workers).where(eq(workers.worker_id, id)).get()?.status;
  return { db, statusOf, registry: makeWorkerRegistry(db) };
};

const register = { workerId: "w1", hostSlug: "studio", name: "Studio 1", capabilities: ["video"] };

describe("worker registry", () => {
  it.effect("registers with defaults, and a repeat refreshes the worker without resetting its history", () => Effect.gen(function* () {
    const { db, registry } = setup();
    yield* registry.register(register);
    const [first] = yield* registry.list();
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
    yield* registry.register({ ...register, hostSlug: "studio-2", name: "Studio 2", capabilities: ["image"], maxConcurrency: 6, version: "2.0.0" });
    const [again] = yield* registry.list();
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
  }));

  it.effect("a heartbeat brings an offline worker online, keeps a draining one draining and keeps omitted measurements", () => Effect.gen(function* () {
    const { db, registry, statusOf } = setup();
    yield* registry.register(register);
    yield* registry.heartbeat("w1", { inFlight: 1, cwnd: 3, ramFreeGb: 8, swapUsedMb: 10, diskFreeGb: 100 });
    markWorkerOffline(db, "w1");

    expect(yield* registry.heartbeat("w1", { inFlight: 2 })).toBe(true);
    expect((yield* registry.list())[0]).toMatchObject({
      status: "online",
      in_flight: 2,
      cwnd: 3,
      ram_free_gb: 8,
      swap_used_mb: 10,
      disk_free_gb: 100,
    });

    expect(yield* registry.drain("w1")).toBe(true);
    yield* registry.heartbeat("w1", { inFlight: 0 });
    expect(statusOf("w1")).toBe("draining");
  }));

  it.effect("keeps a drained worker drained when it only changes what it offers, until it starts again", () => Effect.gen(function* () {
    const { db, registry, statusOf } = setup();
    yield* registry.register(register);
    yield* registry.drain("w1");
    yield* registry.register({ ...register, capabilities: ["video", "agent:codex"], refresh: true });
    expect((yield* registry.list())[0]).toMatchObject({ status: "draining", capabilities_json: '["video","agent:codex"]' });

    yield* registry.register(register);
    expect(statusOf("w1")).toBe("online");
    markWorkerOffline(db, "w1");
    yield* registry.register({ ...register, refresh: true });
    expect(statusOf("w1")).toBe("online");
  }));

  // @spec INV-DISPATCH-099
  it.effect("keeps a drained worker drained while it is away, until it is resumed or starts again", () => Effect.gen(function* () {
    const { db, registry, statusOf } = setup();
    const back = () => Effect.gen(function* () {
      yield* registry.heartbeat("w1", { inFlight: 0 });
      return statusOf("w1");
    });
    yield* registry.register(register);
    yield* registry.drain("w1");
    // Twice, as it may lose its connection again.
    for (const _ of [1, 2]) {
      markWorkerOffline(db, "w1");
      expect([statusOf("w1"), yield* back()]).toEqual(["offline", "draining"]);
    }
    markWorkerOffline(db, "w1");
    yield* registry.register({ ...register, capabilities: ["video", "agent:codex"], refresh: true });
    expect(statusOf("w1")).toBe("draining");

    markWorkerOffline(db, "w1");
    expect([yield* registry.resume("w1"), yield* back()]).toEqual(["offline", "online"]);

    yield* registry.drain("w1");
    markWorkerOffline(db, "w1");
    yield* registry.register(register);
    expect(statusOf("w1")).toBe("online");
    markWorkerOffline(db, "w1");
    expect(yield* back()).toBe("online");
  }));

  it.effect("lists the last load a worker reported since it started, and none for one that reports none", () => Effect.gen(function* () {
    const { db, registry } = setup();
    const loadOf = () => Effect.map(registry.list(), (rows) => rows[0]?.load);
    const film = { name: "film", resource: "gpu", limit: 1, slots: 2, running: 1, waiting: 3 } as const;
    yield* registry.register(register);
    yield* registry.heartbeat("w1", { inFlight: 1 });
    expect(yield* loadOf()).toBeNull();

    yield* registry.heartbeat("w1", { inFlight: 1, load: { queues: [film], cpuBusy: 0.4, gpuBusy: 0.9, gpuMemoryFull: 0.5, gpuMemoryTotalGb: 24 } });
    yield* registry.heartbeat("w1", { inFlight: 1, load: { queues: [film], cpuBusy: 0.5 } });
    yield* registry.register({ ...register, refresh: true });
    // What the last one leaves out is not known any more.
    expect(yield* loadOf()).toEqual({ queues: [film], cpuBusy: 0.5 });

    db.update(workers).set({ load_json: '{"queues":"of a newer version"}' }).run();
    expect(yield* loadOf()).toBeNull();
    yield* registry.heartbeat("w1", { inFlight: 1, load: { queues: [film], cpuBusy: 0.5 } });
    yield* registry.register(register);
    expect(yield* loadOf()).toBeNull();
  }));

  it.effect("lets a drained worker take runs again, but brings no worker back that is gone", () => Effect.gen(function* () {
    const { db, registry, statusOf } = setup();
    yield* registry.register(register);
    yield* registry.drain("w1");
    expect(yield* registry.resume("w1")).toBe("online");
    expect(statusOf("w1")).toBe("online");
    markWorkerOffline(db, "w1");
    expect(yield* registry.resume("w1")).toBe("offline");
    expect(statusOf("w1")).toBe("offline");
  }));

  // A worker that is gone would keep its runs for ever if another one's heartbeat counted for it too.
  it.effect("changes nothing of another worker, whatever one says or is told", () => Effect.gen(function* () {
    const { db, registry } = setup();
    yield* registry.register(register);
    db.insert(workers).values(createWorkersFactory({ worker_id: "gone", status: "draining", last_heartbeat_at: minutesAgo(60) })).run();
    const gone = () => db.select().from(workers).where(eq(workers.worker_id, "gone")).get();
    const before = gone();
    yield* registry.heartbeat("w1", { inFlight: 1 });
    yield* registry.drain("w1");
    yield* registry.resume("w1");
    markWorkerOffline(db, "w1");
    yield* registry.register(register);
    removeWorker(db, "w1");
    expect(gone()).toEqual(before);
  }));

  it.effect("refuses a heartbeat or drain from an unknown worker and records nothing", () => Effect.gen(function* () {
    const { registry } = setup();
    expect(yield* registry.heartbeat("ghost", { inFlight: 0 })).toBe(false);
    expect(yield* registry.drain("ghost")).toBe(false);
    expect(yield* registry.resume("ghost")).toBeUndefined();
    expect(yield* registry.list()).toEqual([]);
  }));

  it.effect("lists workers by status, then host, then id", () => Effect.gen(function* () {
    const { db, registry } = setup();
    for (const [worker_id, host_slug, status] of [
      ["w3", "b", "online"],
      ["w2", "a", "online"],
      ["w1", "a", "online"],
      ["w0", "a", "draining"],
    ] as const) {
      db.insert(workers).values(createWorkersFactory({ worker_id, host_slug, status })).run();
    }
    expect((yield* registry.list()).map((w) => w.worker_id)).toEqual(["w0", "w1", "w2", "w3"]);
  }));

  it.effect("finds live workers whose last beat is older than the cutoff, and removes a worker", () => Effect.gen(function* () {
    const { db, registry } = setup();
    const rows = [
      ["stale-online", "online", minutesAgo(10)],
      ["stale-draining", "draining", minutesAgo(10)],
      ["stale-offline", "offline", minutesAgo(10)],
      ["fresh", "online", minutesAgo(0)],
    ] as const;
    for (const [worker_id, status, last_heartbeat_at] of rows) {
      db.insert(workers).values(createWorkersFactory({ worker_id, status, last_heartbeat_at })).run();
    }
    expect([...staleWorkerIds(db, minutesAgo(5))].sort()).toEqual(["stale-draining", "stale-online"]);

    removeWorker(db, "stale-online");
    expect((yield* registry.list()).map((w) => w.worker_id).sort()).toEqual(["fresh", "stale-draining", "stale-offline"]);
  }));
});
