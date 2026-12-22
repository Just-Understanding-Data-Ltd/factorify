/**
 * How busy the host's GPU is. macOS says through `ioreg`, an AMD GPU on Linux through its driver's
 * files, and an NVIDIA GPU through `nvidia-smi`. Intel's Linux driver gives no reading without root,
 * so it stays unknown there, and then the GPU's tasks run one after the other.
 */
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { HostLoad } from "@tx-agent-kit/application/control-plane/worker";

type GpuLoad = Pick<HostLoad, "gpuBusy" | "gpuMemoryFull" | "gpuMemoryTotalGb">;

const SHARED_MEMORY_BELOW_BYTES = 4 * 1024 ** 3;

/** The busiest GPU speaks for the host, and the smallest memory: nothing here decides which GPU a program picks. */
const busiest = (gpus: ReadonlyArray<GpuLoad>): GpuLoad => {
  const known = (key: keyof GpuLoad, pick: (...values: ReadonlyArray<number>) => number) => {
    const values = gpus.map((gpu) => gpu[key]).filter((value) => value !== undefined);
    return values.length === 0 ? undefined : pick(...values);
  };
  return { gpuBusy: known("gpuBusy", Math.max), gpuMemoryFull: known("gpuMemoryFull", Math.max), gpuMemoryTotalGb: known("gpuMemoryTotalGb", Math.min) };
};

/** The GPU's busy share from `ioreg`, 0 to 1; undefined where there is no such reading. */
export const parseGpuBusy = (ioregOut: string): number | undefined => {
  const percent = /"Device Utilization %"\s*=\s*(\d+)/.exec(ioregOut)?.[1];
  return percent === undefined ? undefined : Number(percent) / 100;
};

/** Lines of "busy %, memory used MiB, memory total MiB"; a GPU writes [N/A] for what it cannot say. */
export const parseNvidiaSmi = (csv: string): GpuLoad =>
  busiest(
    csv.split("\n").map((line) => {
      const [busy = Number.NaN, used = Number.NaN, total = Number.NaN] = line.split(",").map((field) => Number.parseFloat(field));
      return {
        gpuBusy: Number.isFinite(busy) ? busy / 100 : undefined,
        gpuMemoryFull: Number.isFinite(used) && total > 0 ? used / total : undefined,
        gpuMemoryTotalGb: total > 0 ? total / 1024 : undefined,
      };
    }),
  );

const numberIn = (path: string): number | undefined => {
  try {
    const text = readFileSync(path, "utf8").trim();
    return /^\d+$/.test(text) ? Number(text) : undefined;
  } catch {
    return undefined;
  }
};

/** AMD GPUs, from the files the amdgpu driver keeps up to date under /sys/class/drm. */
export const readAmdGpus = (drm = "/sys/class/drm"): GpuLoad => {
  let cards: ReadonlyArray<string> = [];
  try {
    cards = readdirSync(drm).filter((name) => /^card\d+$/.test(name));
  } catch {
    // No GPU driver is loaded.
  }
  return busiest(
    cards.map((card) => {
      const device = join(drm, card, "device");
      const busy = numberIn(join(device, "gpu_busy_percent"));
      const used = numberIn(join(device, "mem_info_vram_used"));
      const vram = numberIn(join(device, "mem_info_vram_total"));
      // A GPU inside the processor is given a small piece of the host's memory and borrows the rest.
      const total = vram === undefined || vram < SHARED_MEMORY_BELOW_BYTES ? undefined : vram;
      return {
        gpuBusy: busy === undefined ? undefined : busy / 100,
        gpuMemoryFull: used === undefined || total === undefined ? undefined : used / total,
        gpuMemoryTotalGb: total === undefined ? undefined : total / 1024 ** 3,
      };
    }),
  );
};

const output = (bin: string, args: ReadonlyArray<string>): string | undefined => {
  try {
    return execFileSync(bin, args, { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return undefined;
  }
};

export const makeGpuLoadReader = (platform: NodeJS.Platform = process.platform): (() => GpuLoad) => {
  if (platform === "darwin") {
    return () => ({ gpuBusy: parseGpuBusy(output("ioreg", ["-r", "-d", "1", "-c", "IOAccelerator"]) ?? "") });
  }
  if (platform !== "linux") return () => ({});
  // Asked once: a host does not gain a GPU while the worker runs.
  const nvidia = output("nvidia-smi", ["-L"]) !== undefined;
  return () =>
    busiest([
      readAmdGpus(),
      ...(nvidia
        ? [parseNvidiaSmi(output("nvidia-smi", ["--query-gpu=utilization.gpu,memory.used,memory.total", "--format=csv,noheader,nounits"]) ?? "")]
        : []),
    ]);
};
