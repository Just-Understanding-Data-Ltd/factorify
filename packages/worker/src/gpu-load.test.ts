import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import { tempDir } from "@factorify/testing/testing";
import { Effect } from "effect";
import { beforeEach } from "vitest";
import { output, parseGpuBusy, parseNvidiaSmi, readAmdGpus } from "./gpu-load";
import { makeHostLoadReader, parseSwapUsedMb } from "./telemetry";
import { fakeProgram, linesOf } from "./testing";

describe("the GPU's load on macOS", () => {
  it("is read from ioreg, and unknown when ioreg does not say", () => {
    expect(parseGpuBusy('"PerformanceStatistics" = {"Device Utilization %"=97,"Renderer Utilization %"=96}')).toBe(0.97);
    expect(parseGpuBusy("")).toBeUndefined();
  });
});

describe("the load of an NVIDIA GPU", () => {
  it("is that of the busiest one, with the memory of the smallest", () => {
    expect(parseNvidiaSmi("0, 0, 24576\n0, 0, 12288\n").gpuMemoryTotalGb).toBe(12);
    expect(parseNvidiaSmi("12, 1024, 24576\n97, 12288, 24576\n")).toEqual({ gpuBusy: 0.97, gpuMemoryFull: 0.5, gpuMemoryTotalGb: 24 });
  });

  it("is unknown where the GPU cannot say, or answers with something else", () => {
    expect(parseNvidiaSmi("[N/A], 6144, 24576\n")).toEqual({ gpuBusy: undefined, gpuMemoryFull: 0.25, gpuMemoryTotalGb: 24 });
    expect(parseNvidiaSmi("No devices were found")).toEqual({ gpuBusy: undefined, gpuMemoryFull: undefined, gpuMemoryTotalGb: undefined });
    expect(parseNvidiaSmi("")).toEqual({ gpuBusy: undefined, gpuMemoryFull: undefined, gpuMemoryTotalGb: undefined });
  });
});

describe("the load of an AMD GPU on Linux", () => {
  let drm = "";
  beforeEach(() => {
    drm = tempDir();
  });
  const card = (name: string, files: Readonly<Record<string, string>>) => {
    mkdirSync(join(drm, name, "device"), { recursive: true });
    for (const [file, text] of Object.entries(files)) {
      const path = join(drm, name, "device", file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `${text}\n`);
    }
  };
  const gb = (count: number) => String(count * 1024 ** 3);
  /** What the driver says of a GPU inside the processor, and of no other. */
  const inProcessor = { "hwmon/hwmon7/in0_label": "vddgfx", "hwmon/hwmon7/in1_label": "vddnb" };

  it.each([2, 8])("counts no memory for a GPU inside the processor that was given %i GB and borrows the host's", (given) => {
    card("card0", { ...inProcessor, gpu_busy_percent: "42", mem_info_vram_used: gb(1), mem_info_vram_total: gb(given), mem_info_gtt_total: gb(14) });
    card("card0-DP-1", {});
    expect(readAmdGpus(drm)).toEqual({ gpuBusy: 0.42, gpuMemoryFull: undefined, gpuMemoryTotalGb: undefined });
  });

  it("counts what a GPU inside the processor was given when that is more than it may borrow", () => {
    card("card0", { ...inProcessor, mem_info_vram_used: gb(24), mem_info_vram_total: gb(96), mem_info_gtt_total: gb(16) });
    expect(readAmdGpus(drm)).toEqual({ gpuBusy: undefined, gpuMemoryFull: 0.25, gpuMemoryTotalGb: 96 });
  });

  it("counts the memory of a card, however small, though it may borrow more", () => {
    card("card0", { "hwmon/hwmon2/in0_label": "vddgfx", mem_info_vram_used: gb(1), mem_info_vram_total: gb(2), mem_info_gtt_total: gb(32) });
    expect(readAmdGpus(drm)).toEqual({ gpuBusy: undefined, gpuMemoryFull: 0.5, gpuMemoryTotalGb: 2 });
  });

  // A share of nothing is no number, and the control plane refuses a heartbeat with one.
  it("counts no memory for a GPU that has none", () => {
    card("card0", { gpu_busy_percent: "5", mem_info_vram_used: "0", mem_info_vram_total: "0" });
    expect(readAmdGpus(drm)).toEqual({ gpuBusy: 0.05, gpuMemoryFull: undefined, gpuMemoryTotalGb: undefined });
  });

  it("takes the busiest of several", () => {
    card("card0", { gpu_busy_percent: "3" });
    card("card1", { gpu_busy_percent: "88", mem_info_vram_used: gb(6), mem_info_vram_total: gb(24) });
    expect(readAmdGpus(drm)).toEqual({ gpuBusy: 0.88, gpuMemoryFull: 0.25, gpuMemoryTotalGb: 24 });
  });

  it("is unknown for another driver, and without one", () => {
    card("card0", {});
    expect(readAmdGpus(drm).gpuBusy).toBeUndefined();
    expect(readAmdGpus(join(drm, "absent")).gpuBusy).toBeUndefined();
  });
});

describe("swap in use", () => {
  it("is read from macOS and from Linux", () => {
    expect(parseSwapUsedMb("vm.swapusage: total = 8192.00M  used = 6596.25M  free = 1595.75M")).toBe(6596.25);
    expect(parseSwapUsedMb("MemTotal: 62358012 kB\nSwapTotal:       8388608 kB\nSwapFree:        4194304 kB\n")).toBe(4096);
    expect(parseSwapUsedMb("")).toBe(0);
  });
});

describe("a GPU whose program hangs", () => {
  // Its worker stood still for as long: it lost its leases and its place on the GPU, while its step there went on beside the next one.
  it("is unknown, holds up nothing else meanwhile, and is not asked again before that one is gone", async () => {
    const bin = tempDir();
    const asked = join(bin, "asked");
    for (const name of ["ioreg", "nvidia-smi"]) fakeProgram(bin, name, [`echo asked >> '${asked}'`, "trap '' TERM", "while :; do sleep 0.1; done"]);
    vi.stubEnv("PATH", `${bin}:${process.env["PATH"] ?? ""}`);
    let lastMs = performance.now();
    let longestMs = 0;
    const ticking = setInterval(() => {
      longestMs = Math.max(longestMs, performance.now() - lastMs);
      lastMs = performance.now();
    }, 10);
    // This host may have an AMD GPU of its own, which says how busy it is without a program.
    const read = makeHostLoadReader(join(bin, "no-gpus"));
    const first = Effect.runPromise(read);
    await vi.waitFor(() => expect(linesOf(asked)).toHaveLength(1), { timeout: 10_000 });
    const readings = [await Effect.runPromise(read), await first];
    clearInterval(ticking);
    expect(readings).toEqual([expect.objectContaining({ gpuBusy: undefined }), expect.objectContaining({ gpuBusy: undefined })]);
    expect(readings.every(({ ramTotalGb }) => ramTotalGb > 0)).toBe(true);
    expect(linesOf(asked)).toHaveLength(1);
    expect(longestMs).toBeLessThan(1_000);
  }, 20_000);
});

describe("a program that the system cannot start", () => {
  // Node throws then in place of telling of it, as when there is no memory left. Nobody caught that, and the worker ended with all its runs.
  // @spec INV-WF-148
  it.effect("says nothing, and is asked again the next time", () => Effect.gen(function* () {
    const bin = tempDir();
    fakeProgram(bin, "said", ["echo said"]);
    const words = ["x".repeat(8 * 1024 * 1024)];
    const said = output(join(bin, "said"), words);
    expect(yield* said).toBeUndefined();
    words.pop();
    expect(yield* said).toBe("said\n");
  }));
});

describe("the free memory on a Mac", () => {
  afterEach(() => void vi.restoreAllMocks());

  it.effect("stays what it last was when vm_stat fails once, and is there also when it never answered", () => Effect.gen(function* () {
    const bin = tempDir();
    const answers = join(bin, "answers");
    const free = (gb: number) => writeFileSync(answers, `Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 65536.\nPages inactive: ${(gb - 1) * 65_536}.\n`);
    fakeProgram(bin, "vm_stat", [`cat '${answers}'`]);
    for (const name of ["sysctl", "ioreg"]) fakeProgram(bin, name, ["exit 1"]);
    vi.stubEnv("PATH", `${bin}:${process.env["PATH"] ?? ""}`);
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const read = Effect.map(makeHostLoadReader(), ({ ramFreeGb }) => ramFreeGb);
    const readings = [yield* read];
    for (const gb of [40, undefined, 30]) {
      if (gb === undefined) rmSync(answers);
      else free(gb);
      readings.push(yield* read);
    }
    expect(readings).toEqual([expect.any(Number), 40, 40, 30]);
  }));
});
