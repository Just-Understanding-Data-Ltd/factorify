import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { minutesAgo, openTestDb, run } from "@factorify/testing/testing";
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
    const { db, registry, statusOf } = setup();
    await run(registry.register(register));
    await run(registry.heartbeat("w1", { inFlight: 1, cwnd: 3, ramFreeGb: 8, swapUsedMb: 10, diskFreeGb: 100 }));
    markWorkerOffline(db, "w1");

    expect(await run(registry.heartbeat("w1", { inFlight: 2 }))).toBe(true);
    expect((await run(registry.list()))[0]).toMatchObject({
      status: "online",
      in_flight: 2,
      cwnd: 3,
      ram_free_gb: 8,
      swap_used_mb: 10,
      disk_free_gb: 100,
    });

    expect(await run(registry.drain("w1"))).toBe(true);
    await run(registry.heartbeat("w1", { inFlight: 0 }));
    expect(statusOf("w1")).toBe("draining");
  });

  it("keeps a drained worker drained when it only changes what it offers, until it starts again", async () => {
    const { db, registry, statusOf } = setup();
    await run(registry.register(register));
    await run(registry.drain("w1"));
    await run(registry.register({ ...register, capabilities: ["video", "agent:codex"], refresh: true }));
    expect((await run(registry.list()))[0]).toMatchObject({ status: "draining", capabilities_json: '["video","agent:codex"]' });

    await run(registry.register(register));
    expect(statusOf("w1")).toBe("online");
    markWorkerOffline(db, "w1");
    await run(registry.register({ ...register, refresh: true }));
    expect(statusOf("w1")).toBe("online");
  });

  // @spec INV-DISPATCH-099
  it("keeps a drained worker drained while it is away, until it is resumed or starts again", async () => {
    const { db, registry, statusOf } = setup();
    const back = async () => {
      await run(registry.heartbeat("w1", { inFlight: 0 }));
      return statusOf("w1");
    };
    await run(registry.register(register));
    await run(registry.drain("w1"));
    // Twice, as it may lose its connection again.
    for (const _ of [1, 2]) {
      markWorkerOffline(db, "w1");
      expect([statusOf("w1"), await back()]).toEqual(["offline", "draining"]);
    }
    markWorkerOffline(db, "w1");
    await run(registry.register({ ...register, capabilities: ["video", "agent:codex"], refresh: true }));
    expect(statusOf("w1")).toBe("draining");

    markWorkerOffline(db, "w1");
    expect([await run(registry.resume("w1")), await back()]).toEqual(["offline", "online"]);

    await run(registry.drain("w1"));
    markWorkerOffline(db, "w1");
    await run(registry.register(register));
    expect(statusOf("w1")).toBe("online");
    markWorkerOffline(db, "w1");
    expect(await back()).toBe("online");
  });

  it("lists the last load a worker reported since it started, and none for one that reports none", async () => {
    const { db, registry } = setup();
    const loadOf = async () => (await run(registry.list()))[0]?.load;
    const film = { name: "film", resource: "gpu", limit: 1, slots: 2, running: 1, waiting: 3 } as const;
    await run(registry.register(register));
    await run(registry.heartbeat("w1", { inFlight: 1 }));
    expect(await loadOf()).toBeNull();

    await run(registry.heartbeat("w1", { inFlight: 1, load: { queues: [film], cpuBusy: 0.4, gpuBusy: 0.9, gpuMemoryFull: 0.5, gpuMemoryTotalGb: 24 } }));
    await run(registry.heartbeat("w1", { inFlight: 1, load: { queues: [film], cpuBusy: 0.5 } }));
    await run(registry.register({ ...register, refresh: true }));
    // What the last one leaves out is not known any more.
    expect(await loadOf()).toEqual({ queues: [film], cpuBusy: 0.5 });

    db.update(workers).set({ load_json: '{"queues":"of a newer version"}' }).run();
    expect(await loadOf()).toBeNull();
    await run(registry.heartbeat("w1", { inFlight: 1, load: { queues: [film], cpuBusy: 0.5 } }));
    await run(registry.register(register));
    expect(await loadOf()).toBeNull();
  });

  it("lets a drained worker take runs again, but brings no worker back that is gone", async () => {
    const { db, registry, statusOf } = setup();
    await run(registry.register(register));
    await run(registry.drain("w1"));
    expect(await run(registry.resume("w1"))).toBe("online");
    expect(statusOf("w1")).toBe("online");
    markWorkerOffline(db, "w1");
    expect(await run(registry.resume("w1"))).toBe("offline");
    expect(statusOf("w1")).toBe("offline");
  });

  // A worker that is gone would keep its runs for ever if another one's heartbeat counted for it too.
  it("changes nothing of another worker, whatever one says or is told", async () => {
    const { db, registry } = setup();
    await run(registry.register(register));
    db.insert(workers).values(createWorkersFactory({ worker_id: "gone", status: "draining", last_heartbeat_at: minutesAgo(60) })).run();
    const gone = () => db.select().from(workers).where(eq(workers.worker_id, "gone")).get();
    const before = gone();
    await run(registry.heartbeat("w1", { inFlight: 1 }));
    await run(registry.drain("w1"));
    await run(registry.resume("w1"));
    markWorkerOffline(db, "w1");
    await run(registry.register(register));
    removeWorker(db, "w1");
    expect(gone()).toEqual(before);
  });

  it("refuses a heartbeat or drain from an unknown worker and records nothing", async () => {
    const { registry } = setup();
    expect(await run(registry.heartbeat("ghost", { inFlight: 0 }))).toBe(false);
    expect(await run(registry.drain("ghost"))).toBe(false);
    expect(await run(registry.resume("ghost"))).toBeUndefined();
    expect(await run(registry.list())).toEqual([]);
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

  it("finds live workers whose last beat is older than the cutoff, and removes a worker", async () => {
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
    expect((await run(registry.list())).map((w) => w.worker_id).sort()).toEqual(["fresh", "stale-draining", "stale-offline"]);
  });
});
