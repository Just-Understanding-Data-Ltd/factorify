/**
 * How busy the host's GPU is. macOS says through `ioreg`, an AMD GPU on Linux through its driver's
 * files, and an NVIDIA GPU through `nvidia-smi`. Intel's Linux driver gives no reading without root,
 * so it stays unknown there, and then the GPU's tasks run one after the other.
 */
import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { HostLoad } from "@factorify/application/control-plane/worker";
import { Effect } from "effect";

type GpuLoad = Pick<HostLoad, "gpuBusy" | "gpuMemoryFull" | "gpuMemoryTotalGb">;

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

/** What a file holds; undefined when there is none. */
export const textIn = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return undefined;
  }
};

const numberIn = (path: string): number | undefined => {
  const text = textIn(path) ?? "";
  return /^\d+$/.test(text) ? Number(text) : undefined;
};

const namesIn = (folder: string): ReadonlyArray<string> => {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
};

/** Whether an AMD GPU sits inside the processor: only there does its driver tell the voltage of the memory controller, "vddnb". */
const isInProcessor = (device: string): boolean => {
  const sensors = join(device, "hwmon");
  return namesIn(sensors).some((sensor) => textIn(join(sensors, sensor, "in1_label")) === "vddnb");
};

/** Where Linux describes its GPUs. */
const LINUX_GPUS = "/sys/class/drm";

/** AMD GPUs, from the files the amdgpu driver keeps up to date there. Without that driver there are none. */
export const readAmdGpus = (drm = LINUX_GPUS): GpuLoad => {
  const cards = namesIn(drm).filter((name) => /^card\d+$/.test(name));
  return busiest(
    cards.map((card) => {
      const device = join(drm, card, "device");
      const busy = numberIn(join(device, "gpu_busy_percent"));
      const used = numberIn(join(device, "mem_info_vram_used"));
      const vram = numberIn(join(device, "mem_info_vram_total"));
      const borrowable = numberIn(join(device, "mem_info_gtt_total")) ?? Number.POSITIVE_INFINITY;
      // A GPU inside the processor is given a piece of the host's memory. Unless that is more than it may borrow, its driver has programs borrow.
      const total = vram !== undefined && vram < borrowable && isInProcessor(device) ? undefined : vram;
      return {
        gpuBusy: busy === undefined ? undefined : busy / 100,
        gpuMemoryFull: used === undefined || !total ? undefined : used / total,
        gpuMemoryTotalGb: total ? total / 1024 ** 3 : undefined,
      };
    }),
  );
};

/** How long a program that answers at once is given. */
const ANSWERS_WITHIN_MS = 2_000;

/**
 * What a program that answers at once prints; undefined when it fails, is not there or hangs. The worker does not stand
 * still meanwhile, or nobody would renew its leases or stop its steps. One that hangs in its driver, as `nvidia-smi` does
 * when a GPU is lost, cannot even be killed, so it is not waited for, and not started again before it is gone.
 */
export const output = (bin: string, args: ReadonlyArray<string>): Effect.Effect<string | undefined> => {
  let isThere = false;
  return Effect.callback((resume) => {
    if (isThere) return resume(Effect.succeed(undefined));
    isThere = true;
    const giveUp = setTimeout(() => resume(Effect.succeed(undefined)), 1.5 * ANSWERS_WITHIN_MS);
    const end = (said: string | undefined) => {
      isThere = false;
      clearTimeout(giveUp);
      resume(Effect.succeed(said));
    };
    try {
      execFile(bin, args, { encoding: "utf8", timeout: ANSWERS_WITHIN_MS, killSignal: "SIGKILL" }, (error, stdout) => end(error ? undefined : stdout));
    } catch {
      // Node throws where the system starts nothing, as when it has no memory left.
      end(undefined);
    }
  });
};

export const makeGpuLoadReader = (drm = LINUX_GPUS): Effect.Effect<GpuLoad> => {
  if (process.platform === "darwin") {
    return Effect.map(output("ioreg", ["-r", "-d", "1", "-c", "IOAccelerator"]), (said = "") => ({ gpuBusy: parseGpuBusy(said) }));
  }
  if (process.platform !== "linux") return Effect.succeed({});
  const nvidia = output("nvidia-smi", ["--query-gpu=utilization.gpu,memory.used,memory.total", "--format=csv,noheader,nounits"]);
  return Effect.map(nvidia, (said = "") => busiest([readAmdGpus(drm), parseNvidiaSmi(said)]));
};
