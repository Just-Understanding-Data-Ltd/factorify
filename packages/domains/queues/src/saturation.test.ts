import { describe, expect, it } from "vitest";
import { planQueueReplenishment, summarizeQueueSaturation, type QueueDepthInput } from "./saturation";

const makeQueue = (overrides: Partial<QueueDepthInput> & { readonly id: string }): QueueDepthInput => ({
  kind: "intake",
  status: "active",
  running: 0,
  queued: 0,
  limit: 3,
  max_concurrency: 3,
  consecutive_failures: 0,
  ...overrides,
});

describe("planQueueReplenishment", () => {
  it("distributes a capped budget fairly in round-robin across equal-share intake queues", () => {
    const queues = [
      makeQueue({ id: "alpha", running: 1, queued: 0 }),
      makeQueue({ id: "beta", running: 0, queued: 0 }),
      makeQueue({ id: "gamma", running: 3, queued: 1 }),
      makeQueue({ id: "delta", running: 2, queued: 0 }),
    ];

    const plan = planQueueReplenishment(queues, { watermark: 4, repeatedFailures: 3, maxTotalEnqueue: 5 });

    expect(plan.get("alpha")).toEqual({ deficit: 3, plannedEnqueue: 2, andonSlowed: false });
    expect(plan.get("beta")).toEqual({ deficit: 4, plannedEnqueue: 2, andonSlowed: false });
    expect(plan.get("gamma")).toEqual({ deficit: 0, plannedEnqueue: 0, andonSlowed: false });
    expect(plan.get("delta")).toEqual({ deficit: 2, plannedEnqueue: 1, andonSlowed: false });
  });

  it("skips paused, draining, resource, and Andon-slowed queues", () => {
    const queues = [
      makeQueue({ id: "active-ok", running: 0, queued: 0 }),
      makeQueue({ id: "paused-q", status: "paused", running: 0, queued: 0 }),
      makeQueue({ id: "draining-q", status: "draining", running: 0, queued: 0 }),
      makeQueue({ id: "andon-q", consecutive_failures: 3, running: 0, queued: 0 }),
      makeQueue({ id: "gpu-render", kind: "resource", running: 0, queued: 0 }),
    ];

    const plan = planQueueReplenishment(queues, { watermark: 3, repeatedFailures: 3 });

    expect(plan.get("active-ok")).toEqual({ deficit: 3, plannedEnqueue: 3, andonSlowed: false });
    expect(plan.get("paused-q")).toEqual({ deficit: 0, plannedEnqueue: 0, andonSlowed: false });
    expect(plan.get("draining-q")).toEqual({ deficit: 0, plannedEnqueue: 0, andonSlowed: false });
    expect(plan.get("andon-q")).toEqual({ deficit: 0, plannedEnqueue: 0, andonSlowed: true });
    expect(plan.get("gpu-render")).toEqual({ deficit: 0, plannedEnqueue: 0, andonSlowed: false });
  });
});

describe("summarizeQueueSaturation", () => {
  it("aggregates GPU/CPU/RAM load, resource queues, and 25% intake share splits", () => {
    const report = summarizeQueueSaturation({
      watermark: 4,
      repeatedFailures: 3,
      queues: [
        makeQueue({ id: "q1", running: 3, queued: 1 }),
        makeQueue({ id: "q2", running: 3, queued: 0 }),
        makeQueue({ id: "q3", running: 3, queued: 2 }),
        makeQueue({ id: "q4", running: 3, queued: 1 }),
      ],
      workers: [
        {
          status: "online",
          ram_free_gb: 52.4,
          load: {
            cpuBusy: 0.62,
            gpuBusy: 0.94,
            queues: [
              { name: "gpu-render", resource: "gpu", limit: 2, slots: 2, running: 2, waiting: 1 },
              { name: "agent", resource: "provider", limit: 6, slots: 6, running: 4, waiting: 0 },
            ],
          },
        },
        {
          status: "offline",
          ram_free_gb: 10,
          load: { cpuBusy: 0.99, gpuBusy: 0.1, queues: [{ name: "gpu-render", resource: "gpu", limit: 1, slots: 1, running: 1, waiting: 0 }] },
        },
      ],
    });

    expect(report.onlineWorkers).toBe(1);
    expect(report.totalRunning).toBe(12);
    expect(report.totalQueued).toBe(4);
    expect(report.maxGpuBusy).toBe(0.94);
    expect(report.maxCpuBusy).toBe(0.62);
    expect(report.minRamFreeGb).toBe(52.4);
    expect(report.resources).toEqual([
      { name: "agent", resource: "provider", running: 4, limit: 6, slots: 6, waiting: 0 },
      { name: "gpu-render", resource: "gpu", running: 2, limit: 2, slots: 2, waiting: 1 },
    ]);
    expect(report.queues.map((q) => ({ id: q.id, sharePct: q.sharePct, deficit: q.deficit }))).toEqual([
      { id: "q1", sharePct: 25, deficit: 0 },
      { id: "q2", sharePct: 25, deficit: 1 },
      { id: "q3", sharePct: 25, deficit: 0 },
      { id: "q4", sharePct: 25, deficit: 0 },
    ]);
  });
});
