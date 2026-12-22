import { describe, expect, it } from "vitest";
import { type HostLoad, initialLaneState, lane, LANE_HOLD_MS, memoryPressure, nextLaneState, parseLanes } from "./lanes";

const idle: HostLoad = { ramFreeGb: 80, ramTotalGb: 128, swapUsedMb: 0, cpuBusy: 0.1, gpuBusy: 0 };
const look = (over: Partial<Parameters<typeof nextLaneState>[2]> = {}) => ({ inFlight: 0, load: idle, rateLimited: false, atMs: 1_000, ...over });

describe("lanes written as text", () => {
  it("name a capability and its slots", () => {
    expect(parseLanes("gpu:heavy=1, agent=4,render=3")).toEqual({
      ok: true,
      lanes: [
        { capability: "gpu:heavy", max: 1, bound: "gpu" },
        { capability: "agent", max: 4, bound: "quota" },
        { capability: "render", max: 3, bound: "cpu" },
      ],
    });
  });

  it.each(["", "gpu", "gpu=0", "gpu=two", "gpu=1,gpu=2"])("refuse %j", (text) => {
    expect(parseLanes(text).ok).toBe(false);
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

describe("a lane's limit", () => {
  const render = lane("render", 4);
  const agent = lane("agent", 8);
  const gpu = lane("gpu", 2);

  // @spec INV-STAGE-008
  // @spec INV-WF-032
  it("rises one at a time, only while every slot is in use, up to its ceiling", () => {
    expect(nextLaneState(render, { limit: 2, holdUntilMs: 0 }, look({ inFlight: 1 })).limit).toBe(2);
    expect(nextLaneState(render, { limit: 2, holdUntilMs: 0 }, look({ inFlight: 2 })).limit).toBe(3);
    expect(nextLaneState(render, { limit: 4, holdUntilMs: 0 }, look({ inFlight: 4 })).limit).toBe(4);
  });

  // @spec INV-STAGE-008
  // @spec INV-WF-032
  it("halves a processor lane on a full processor, and leaves the other lanes alone", () => {
    const load = { ...idle, cpuBusy: 0.97 };
    expect(nextLaneState(render, { limit: 4, holdUntilMs: 0 }, look({ inFlight: 4, load })).limit).toBe(2);
    expect(nextLaneState(agent, { limit: 4, holdUntilMs: 0 }, look({ inFlight: 4, load })).limit).toBe(5);
  });

  // @spec INV-STAGE-008
  // @spec INV-WF-032
  it("halves an agent lane when its provider refuses work, then holds before it climbs again", () => {
    const backedOff = nextLaneState(agent, { limit: 8, holdUntilMs: 0 }, look({ inFlight: 8, rateLimited: true }));
    expect(backedOff).toEqual({ limit: 4, holdUntilMs: 1_000 + LANE_HOLD_MS });
    expect(nextLaneState(agent, backedOff, look({ inFlight: 4, atMs: 2_000 })).limit).toBe(4);
    expect(nextLaneState(agent, backedOff, look({ inFlight: 4, rateLimited: true, atMs: 2_000 })).limit).toBe(4);
    expect(nextLaneState(agent, backedOff, look({ inFlight: 4, atMs: 1_000 + LANE_HOLD_MS })).limit).toBe(5);
  });

  // @spec INV-STAGE-008
  // @spec INV-WF-032
  it("adds a second GPU job only while the first leaves the GPU room", () => {
    const one = { limit: 1, holdUntilMs: 0 };
    expect(nextLaneState(gpu, one, look({ inFlight: 1, load: { ...idle, gpuBusy: 0.99 } })).limit).toBe(1);
    expect(nextLaneState(gpu, one, look({ inFlight: 1, load: { ...idle, gpuBusy: 0.4 } })).limit).toBe(2);
    expect(nextLaneState(gpu, one, look({ inFlight: 1, load: { ...idle, gpuBusy: undefined } })).limit).toBe(1);
  });

  // @spec INV-STAGE-008
  it("follows the GPU's own memory: no second job without room for it, and half as many when it is full", () => {
    const two = { limit: 2, holdUntilMs: 0 };
    const roomy = lane("gpu", 4);
    expect(nextLaneState(roomy, two, look({ inFlight: 2, load: { ...idle, gpuMemoryFull: 0.5 } })).limit).toBe(3);
    expect(nextLaneState(roomy, two, look({ inFlight: 2, load: { ...idle, gpuMemoryFull: 0.7 } })).limit).toBe(2);
    expect(nextLaneState(roomy, two, look({ inFlight: 2, load: { ...idle, gpuMemoryFull: 0.97 } })).limit).toBe(1);
  });

  // @spec INV-STAGE-008
  // @spec INV-WF-032
  it("falls in every lane when memory runs out, but never below one", () => {
    const load = { ...idle, ramFreeGb: 10 };
    for (const each of [render, agent, gpu]) {
      expect(nextLaneState(each, { limit: 2, holdUntilMs: 0 }, look({ load })).limit).toBe(1);
      expect(nextLaneState(each, { limit: 1, holdUntilMs: 0 }, look({ load })).limit).toBe(1);
    }
  });

  it("starts agents at their ceiling and local work at two", () => {
    expect(initialLaneState(agent).limit).toBe(8);
    expect(initialLaneState(render).limit).toBe(2);
    expect(initialLaneState(lane("gpu", 1)).limit).toBe(1);
  });
});
