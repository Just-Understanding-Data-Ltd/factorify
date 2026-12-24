import { statfsSync } from "node:fs";
import { cpus, freemem, totalmem } from "node:os";
import type { HostLoad } from "@factorify/application/control-plane/worker";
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
const freeOnMac = (): number | undefined => {
  const said = output("vm_stat", []);
  if (said === undefined) return undefined;
  const pageSize = Number(/page size of (\d+) bytes/.exec(said)?.[1] ?? 16_384);
  const pages = (kind: string) => Number(new RegExp(`Pages ${kind}:\\s+(\\d+)\\.`).exec(said)?.[1] ?? 0);
  return (pages("free") + pages("inactive") + pages("speculative")) * pageSize;
};

const freeOnDisk = (): number => {
  try {
    const { bavail, bsize } = statfsSync("/");
    return bavail * bsize;
  } catch {
    return 0;
  }
};

/** Free memory, swap and disk, without touching a folder macOS asks permission for. */
const readMemoryAndDisk = () => {
  const isMac = process.platform === "darwin";
  return {
    ramFreeGb: toGb((isMac ? freeOnMac() : undefined) ?? freemem()),
    ramTotalGb: toGb(totalmem()),
    swapUsedMb: parseSwapUsedMb((isMac ? output("sysctl", ["vm.swapusage"]) : textIn("/proc/meminfo")) ?? ""),
    diskFreeGb: toGb(freeOnDisk()),
  };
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

/** Reads the host's load; the processor's share is what it did since the last reading. */
export const makeHostLoadReader = () => {
  let before = cpuTimes();
  const readGpuLoad = makeGpuLoadReader();
  return (): HostLoad & { readonly diskFreeGb: number } => {
    const now = cpuTimes();
    const elapsed = now.total - before.total;
    const cpuBusy = elapsed > 0 ? 1 - (now.idle - before.idle) / elapsed : 0;
    before = now;
    return { ...readMemoryAndDisk(), cpuBusy, ...readGpuLoad() };
  };
};
