import { existsSync, statSync } from "node:fs";

export interface RuntimeMetricsSnapshot {
  readonly uptimeSec: number;
  readonly totalRequests: number;
  readonly error4xxCount: number;
  readonly error5xxCount: number;
  readonly p50LatencyMs: number;
  readonly p95LatencyMs: number;
  readonly p99LatencyMs: number;
  readonly rssMb: number;
  readonly heapUsedMb: number;
  readonly sqliteDbBytes: number;
  readonly sqliteWalBytes: number;
  readonly sseSubscribers: number;
}

const safeFileSize = (path: string): number => {
  try {
    return existsSync(path) ? statSync(path).size : 0;
  } catch {
    return 0;
  }
};

const percentile = (sorted: ReadonlyArray<number>, p: number): number => {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round((sorted[idx] ?? 0) * 100) / 100;
};

export const makeRuntimeMetricsTracker = (dbPath: string, getSseCount: () => number) => {
  const startedAt = Date.now();
  const latencies: Array<number> = [];
  let totalRequests = 0;
  let error4xxCount = 0;
  let error5xxCount = 0;

  return {
    recordRequest: (durationMs: number, statusCode: number) => {
      totalRequests += 1;
      if (statusCode >= 500) error5xxCount += 1;
      else if (statusCode >= 400) error4xxCount += 1;
      latencies.push(durationMs);
      if (latencies.length > 500) latencies.shift();
    },

    snapshot: (): RuntimeMetricsSnapshot => {
      const sorted = [...latencies].sort((a, b) => a - b);
      const mem = process.memoryUsage();
      const dbBytes = dbPath !== ":memory:" ? safeFileSize(dbPath) : 0;
      const walBytes = dbPath !== ":memory:" ? safeFileSize(`${dbPath}-wal`) : 0;
      return {
        uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
        totalRequests,
        error4xxCount,
        error5xxCount,
        p50LatencyMs: percentile(sorted, 50),
        p95LatencyMs: percentile(sorted, 95),
        p99LatencyMs: percentile(sorted, 99),
        rssMb: Math.round((mem.rss / (1024 * 1024)) * 10) / 10,
        heapUsedMb: Math.round((mem.heapUsed / (1024 * 1024)) * 10) / 10,
        sqliteDbBytes: dbBytes,
        sqliteWalBytes: walBytes,
        sseSubscribers: getSseCount(),
      };
    },
  };
};

export type RuntimeMetricsTracker = ReturnType<typeof makeRuntimeMetricsTracker>;
