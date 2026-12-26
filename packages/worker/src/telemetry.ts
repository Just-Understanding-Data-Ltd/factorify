import { statfsSync } from "node:fs";
import { cpus, freemem, totalmem } from "node:os";
import type { HostLoad } from "@factorify/application/control-plane/worker";
import { Effect } from "effect";
import { makeGpuLoadReader, output, textIn } from "./gpu-load";

/** Swap in use, from macOS's `sysctl vm.swapusage` or Linux's /proc/meminfo. */
export const parseSwapUsedMb = (text: string): number => {
  const mac = /used\s*=\s*([0-9.]+)M/.exec(text)?.[1];
  if (mac !== undefined) return Number(mac);
  const [total, free] = ["SwapTotal", "SwapFree"].map((name) => Number(new RegExp(`^${name}:\\s+(\\d+) kB`, "m").exec(text)?.[1] ?? 0));
  return ((total ?? 0) - (free ?? 0)) / 1024;
};

const toGb = (bytes: number): number => Number((bytes / 1024 ** 3).toFixed(2));

/** What macOS would give a program that asked, which is more than it calls free. */
const freeOnMac = (said: string | undefined): number | undefined => {
  if (said === undefined) return undefined;
  const pageSize = Number(/page size of (\d+) bytes/.exec(said)?.[1] ?? 16_384);
  const pages = (kind: string) => Number(new RegExp(`Pages ${kind}:\\s+(\\d+)\\.`).exec(said)?.[1] ?? 0);
  return (pages("free") + pages("inactive") + pages("speculative")) * pageSize;
};

/** What the disk holds, or nothing when it cannot be read: a disk that was not measured must not look full. */
const diskSpace = (): { readonly diskFreeGb?: number; readonly diskTotalGb?: number } => {
  try {
    const { bavail, blocks, bsize } = statfsSync("/");
    return { diskFreeGb: toGb(bavail * bsize), diskTotalGb: toGb(blocks * bsize) };
  } catch {
    return {};
  }
};

/** Free memory, swap and disk, without touching a folder macOS asks permission for. */
const makeMemoryAndDiskReader = () => {
  const nothing = Effect.succeed(undefined);
  const [vmStat, swapUsage] = process.platform === "darwin" ? [output("vm_stat", []), output("sysctl", ["vm.swapusage"])] : [nothing, nothing];
  /** What `vm_stat` said last. When it fails once, that is nearer than `freemem`, which on a Mac is far lower and would hold work back. */
  let lastOnMac: number | undefined;
  return Effect.map(Effect.all([vmStat, swapUsage], { concurrency: "unbounded" }), ([free, swap]) => {
    lastOnMac = freeOnMac(free) ?? lastOnMac;
    return {
      ramFreeGb: toGb(lastOnMac ?? freemem()),
      ramTotalGb: toGb(totalmem()),
      swapUsedMb: parseSwapUsedMb(swap ?? textIn("/proc/meminfo") ?? ""),
      ...diskSpace(),
    };
  });
};

const cpuTimes = () => {
  let idle = 0;
  let total = 0;
  for (const { times } of cpus()) {
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return { idle, total };
};

/** Reads the host's load; the processor's share is what it did since the last reading. `drm` is where Linux describes its GPUs. */
export const makeHostLoadReader = (drm?: string): Effect.Effect<HostLoad & { readonly diskFreeGb?: number; readonly diskTotalGb?: number }> => {
  let before = cpuTimes();
  return Effect.map(Effect.all([makeMemoryAndDiskReader(), makeGpuLoadReader(drm)], { concurrency: "unbounded" }), ([memoryAndDisk, gpu]) => {
    const now = cpuTimes();
    const elapsed = now.total - before.total;
    const cpuBusy = elapsed > 0 ? 1 - (now.idle - before.idle) / elapsed : 0;
    before = now;
    return { ...memoryAndDisk, cpuBusy, ...gpu };
  });
};
