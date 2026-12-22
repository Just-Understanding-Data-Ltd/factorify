import { describe, expect, it } from "vitest";
import { type HostLoad, initialQueueState, memoryPressure, nextQueueState, parseWorkerQueues, QUEUE_HOLD_MS, readWorkerQueues, workerQueue, workerQueueText } from "./worker-queues";

const idle: HostLoad = { ramFreeGb: 80, ramTotalGb: 128, swapUsedMb: 0, cpuBusy: 0.1, gpuBusy: 0 };
const look = (over: Partial<Parameters<typeof nextQueueState>[2]> = {}) => ({ inFlight: 0, load: idle, rateLimited: false, atMs: 1_000, ...over });

describe("the settings of worker queues", () => {
  const film = { name: "film", slots: 2, resource: "gpu", memoryGb: 20 };
  const agent = { name: "agent", slots: 4, resource: "provider" };
  const render = { name: "render", slots: 3, resource: "general" };

  it("are the same from code and from text", () => {
    expect(readWorkerQueues({ film: { slots: 2, resource: "gpu", memoryGb: 20 }, agent: 4, render: { slots: 3, resource: "general" } })).toEqual({ ok: true, queues: [film, agent, render] });
    const parsed = parseWorkerQueues("film=2@gpu:20gb, agent=4,render=3@general");
    expect(parsed.ok && readWorkerQueues(parsed.settings)).toEqual({ ok: true, queues: [film, agent, render] });
    expect([workerQueue("film", { slots: 2, resource: "gpu", memoryGb: 20 }), workerQueue("agent", 4)].map(workerQueueText)).toEqual(["film=2@gpu:20gb", "agent=4@provider"]);
  });

  it.each([
    ["gpu", "gpu"],
    ["gpu:heavy", "gpu"],
    ["agent", "provider"],
    ["agent-bridge", "provider"],
    ["agent:claude", "provider"],
    ["media:elevenlabs", "provider"],
    ["render", "general"],
    ["ffmpeg", "general"],
  ])("say what %s uses up by its name: %s", (name, resource) => {
    expect(workerQueue(name, 1).resource).toBe(resource);
  });

  it.each(["gpu", "gpu=two", "gpu=1,gpu=2", "gpu=1@", "gpu=1@cpu", "gpu=1@gpu:20", "gpu=1@gpu:lots"])("are refused as the text %j", (text) => {
    expect(parseWorkerQueues(text).ok).toBe(false);
  });

  it.each([{}, { gpu: 0 }, { gpu: 1.5 }, { "g pu": 1 }, { gpu: { slots: 1, memoryGb: 0 } }, { gpu: { slots: 1, memoryGb: Number.NaN } }])("are refused as %j", (settings) => {
    expect(readWorkerQueues(settings).ok).toBe(false);
  });
});

describe("memory pressure", () => {
  it("ignores old swap while plenty of memory is free, and counts it when it is not", () => {
    expect(memoryPressure({ ramFreeGb: 61.6, ramTotalGb: 128, swapUsedMb: 6596 })).toBe("healthy");
    expect(memoryPressure({ ramFreeGb: 24, ramTotalGb: 128, swapUsedMb: 6596 })).toBe("congested");
    expect(memoryPressure({ ramFreeGb: 24, ramTotalGb: 128, swapUsedMb: 0 })).toBe("warm");
    expect(memoryPressure({ ramFreeGb: 12, ramTotalGb: 128, swapUsedMb: 0 })).toBe("congested");
  });
});

describe("memory pressure on a smaller host", () => {
  it.each([
    [20, "healthy"],
    [6, "warm"],
    [3, "congested"],
  ])("with %d of 30 GB free is %s", (ramFreeGb, pressure) => {
    expect(memoryPressure({ ramFreeGb, ramTotalGb: 30, swapUsedMb: 0 })).toBe(pressure);
  });
});

describe("a worker queue's limit", () => {
  const render = workerQueue("render", 4);
  const agent = workerQueue("agent", 8);
  const gpu = workerQueue("gpu", 2);

  // @spec INV-WF-032
  it("rises one at a time, only while every slot is in use, up to its ceiling", () => {
    expect(nextQueueState(render, { limit: 2, holdUntilMs: 0 }, look({ inFlight: 1 })).limit).toBe(2);
    expect(nextQueueState(render, { limit: 2, holdUntilMs: 0 }, look({ inFlight: 2 })).limit).toBe(3);
    expect(nextQueueState(render, { limit: 4, holdUntilMs: 0 }, look({ inFlight: 4 })).limit).toBe(4);
  });

  // @spec INV-WF-032
  it("halves a processor queue on a full processor, and leaves the other queues alone", () => {
    const load = { ...idle, cpuBusy: 0.97 };
    expect(nextQueueState(render, { limit: 4, holdUntilMs: 0 }, look({ inFlight: 4, load })).limit).toBe(2);
    expect(nextQueueState(agent, { limit: 4, holdUntilMs: 0 }, look({ inFlight: 4, load })).limit).toBe(5);
  });

  // @spec INV-WF-032
  it("halves an agent queue when its provider refuses work, then holds before it climbs again", () => {
    const backedOff = nextQueueState(agent, { limit: 8, holdUntilMs: 0 }, look({ inFlight: 8, rateLimited: true }));
    expect(backedOff).toEqual({ limit: 4, holdUntilMs: 1_000 + QUEUE_HOLD_MS });
    expect(nextQueueState(agent, backedOff, look({ inFlight: 4, atMs: 2_000 })).limit).toBe(4);
    expect(nextQueueState(agent, backedOff, look({ inFlight: 4, rateLimited: true, atMs: 2_000 })).limit).toBe(4);
    expect(nextQueueState(agent, backedOff, look({ inFlight: 4, atMs: 1_000 + QUEUE_HOLD_MS })).limit).toBe(5);
  });

  // @spec INV-WF-032
  it("adds a second GPU job only while the first leaves the GPU room", () => {
    const one = { limit: 1, holdUntilMs: 0 };
    expect(nextQueueState(gpu, one, look({ inFlight: 1, load: { ...idle, gpuBusy: 0.99 } })).limit).toBe(1);
    expect(nextQueueState(gpu, one, look({ inFlight: 1, load: { ...idle, gpuBusy: 0.4 } })).limit).toBe(2);
    expect(nextQueueState(gpu, one, look({ inFlight: 1, load: { ...idle, gpuBusy: undefined } })).limit).toBe(1);
  });

  // @spec INV-WF-032
  it("follows the GPU's own memory: no second job without room for it, and half as many when it is full", () => {
    const two = { limit: 2, holdUntilMs: 0 };
    const roomy = workerQueue("gpu", 4);
    expect(nextQueueState(roomy, two, look({ inFlight: 2, load: { ...idle, gpuMemoryFull: 0.5 } })).limit).toBe(3);
    expect(nextQueueState(roomy, two, look({ inFlight: 2, load: { ...idle, gpuMemoryFull: 0.7 } })).limit).toBe(2);
    expect(nextQueueState(roomy, two, look({ inFlight: 2, load: { ...idle, gpuMemoryFull: 0.97 } })).limit).toBe(1);
  });

  // @spec INV-WF-032
  it("falls in every queue when memory runs out, but never below one", () => {
    const load = { ...idle, ramFreeGb: 10 };
    for (const each of [render, agent, gpu]) {
      expect(nextQueueState(each, { limit: 2, holdUntilMs: 0 }, look({ load })).limit).toBe(1);
      expect(nextQueueState(each, { limit: 1, holdUntilMs: 0 }, look({ load })).limit).toBe(1);
    }
  });

  it("starts agents at their ceiling and local work at two", () => {
    expect(initialQueueState(agent).limit).toBe(8);
    expect(initialQueueState(render).limit).toBe(2);
    expect(initialQueueState(workerQueue("gpu", 1)).limit).toBe(1);
  });
});
