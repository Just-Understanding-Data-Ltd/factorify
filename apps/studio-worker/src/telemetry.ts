import { execFileSync } from "node:child_process";
import { freemem, totalmem } from "node:os";
import { statfsSync } from "node:fs";

interface HostMemorySnapshot {
  readonly ramFreeGb: number;
  readonly ramTotalGb: number;
  readonly swapUsedMb: number;
  readonly diskFreeGb: number;
}

const parseSwapUsedMb = (sysctlOut: string): number => {
  const m = /used\s*=\s*([0-9.]+)M/.exec(sysctlOut);
  return m?.[1] ? Number(m[1]) : 0;
};

/** Read Apple Silicon unified RAM, swap, and disk headroom safely (zero TCC paths touched). */
export const readHostMemorySnapshot = (diskPath = "/"): HostMemorySnapshot => {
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

interface AimdGovernorLimits {
  readonly renderCwnd: number;
  readonly gpuHeavyCwnd: number;
  readonly pressureState: "healthy" | "warm" | "congested";
}

/**
 * Unified Apple Silicon AIMD Governor:
 * Couples gpu:heavy (LTX-2.3 ~21 GB) and centralised Remotion render-host concurrency
 * so Remotion automatically throttles (3 -> 1) under unified-memory or swap pressure.
 */
export const computeUnifiedAimdLimits = (params: {
  readonly mem: HostMemorySnapshot;
  readonly gpuHeavyInFlight: number;
  readonly maxRenderConcurrency: number;
  readonly currentRenderCwnd: number;
}): AimdGovernorLimits => {
  // macOS leaves pages in swap long after pressure passes, so swap only counts as pressure while
  // free RAM is also below the comfortable 32 GB mark.
  const ramTight = params.mem.ramFreeGb < 32;
  const congested = params.mem.ramFreeGb < 18 || (ramTight && params.mem.swapUsedMb > 4096);
  const warm = ramTight || params.gpuHeavyInFlight > 0;

  if (congested) {
    return {
      renderCwnd: 1,
      gpuHeavyCwnd: 1,
      pressureState: "congested",
    };
  }
  if (warm) {
    const nextRender = Math.max(1, Math.min(2, params.maxRenderConcurrency));
    return {
      renderCwnd: nextRender,
      gpuHeavyCwnd: 1,
      pressureState: "warm",
    };
  }
  const ramped = Math.min(params.maxRenderConcurrency, Math.max(1, params.currentRenderCwnd + 1));
  return {
    renderCwnd: ramped,
    gpuHeavyCwnd: 1,
    pressureState: "healthy",
  };
};
