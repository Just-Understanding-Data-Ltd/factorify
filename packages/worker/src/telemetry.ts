import { execFileSync } from "node:child_process";
import { readFileSync, statfsSync } from "node:fs";
import { cpus, freemem, totalmem } from "node:os";
import type { HostLoad } from "@tx-agent-kit/application/control-plane/worker";
import { makeGpuLoadReader } from "./gpu-load";

interface HostMemorySnapshot {
  readonly ramFreeGb: number;
  readonly ramTotalGb: number;
  readonly swapUsedMb: number;
  readonly diskFreeGb: number;
}

/** Swap in use, from macOS's `sysctl vm.swapusage` or Linux's /proc/meminfo. */
export const parseSwapUsedMb = (text: string): number => {
  const mac = /used\s*=\s*([0-9.]+)M/.exec(text)?.[1];
  if (mac !== undefined) return Number(mac);
  const [total, free] = ["SwapTotal", "SwapFree"].map((name) => Number(new RegExp(`^${name}:\\s+(\\d+) kB`, "m").exec(text)?.[1] ?? 0));
  return ((total ?? 0) - (free ?? 0)) / 1024;
};

/** Free memory, swap and disk, without touching a folder macOS asks permission for. */
const readHostMemorySnapshot = (diskPath = "/"): HostMemorySnapshot => {
  const ramTotalGb = Number((totalmem() / 1024 ** 3).toFixed(2));
  let ramFreeGb = Number((freemem() / 1024 ** 3).toFixed(2));
  let swapUsedMb = 0;

  if (process.platform === "darwin") {
    try {
      const vmOut = execFileSync("vm_stat", [], { encoding: "utf8", timeout: 2000 });
      const pageSizeMatch = /page size of (\d+) bytes/.exec(vmOut);
      const pageSize = pageSizeMatch?.[1] ? Number(pageSizeMatch[1]) : 16384;
      const grab = (label: string): number => {
        const rx = new RegExp(`${label}:\\s+(\\d+)\\.`);
        const m = rx.exec(vmOut);
        return m?.[1] ? Number(m[1]) : 0;
      };
      const availPages = grab("Pages free") + grab("Pages inactive") + grab("Pages speculative");
      ramFreeGb = Number(((availPages * pageSize) / 1024 ** 3).toFixed(2));
    } catch {
      // Fall back to os.freemem()
    }
    try {
      const swOut = execFileSync("sysctl", ["vm.swapusage"], { encoding: "utf8", timeout: 2000 });
      swapUsedMb = parseSwapUsedMb(swOut);
    } catch {
      swapUsedMb = 0;
    }
  } else if (process.platform === "linux") {
    try {
      swapUsedMb = parseSwapUsedMb(readFileSync("/proc/meminfo", "utf8"));
    } catch {
      swapUsedMb = 0;
    }
  }

  let diskFreeGb = 0;
  try {
    const st = statfsSync(diskPath);
    diskFreeGb = Number(((Number(st.bavail) * Number(st.bsize)) / 1024 ** 3).toFixed(2));
  } catch {
    diskFreeGb = 0;
  }

  return { ramFreeGb, ramTotalGb, swapUsedMb, diskFreeGb };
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
  return (): HostMemorySnapshot & HostLoad => {
    const now = cpuTimes();
    const elapsed = now.total - before.total;
    const cpuBusy = elapsed > 0 ? 1 - (now.idle - before.idle) / elapsed : 0;
    before = now;
    return { ...readHostMemorySnapshot("/"), cpuBusy, ...readGpuLoad() };
  };
};
