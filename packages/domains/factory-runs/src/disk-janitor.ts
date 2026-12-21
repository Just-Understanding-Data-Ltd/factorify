import { readdirSync, rmSync, statSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";

export interface LocalCachePolicy {
  readonly cacheDir: string;
  readonly minFreeGb: number;
  readonly maxAgeDays: number;
  readonly verifiedR2Keys: ReadonlySet<string>;
}

export interface EvictionSummary {
  readonly evictedFiles: ReadonlyArray<string>;
  readonly freedBytes: number;
  readonly freeGbAfter: number;
}

const freeGbAt = (dir: string): number => {
  const st = statfsSync(dir);
  return (Number(st.bavail) * Number(st.bsize)) / (1024 ** 3);
};

/**
 * Self-cleaning disk janitor:
 * Only evicts local cached final files that are ALREADY SHA-256-verified in R2,
 * when file age exceeds `maxAgeDays` OR host free disk drops below `minFreeGb`.
 */
export const enforceLocalFinalCachePolicy = (
  policy: LocalCachePolicy,
): Effect.Effect<EvictionSummary> =>
  Effect.sync(() => {
    const nowMs = Date.now();
    const maxAgeMs = policy.maxAgeDays * 86_400_000;
    const entries = readdirSync(policy.cacheDir, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => {
        const full = join(policy.cacheDir, e.name);
        const st = statSync(full);
        return { name: e.name, full, size: st.size, mtimeMs: st.mtimeMs };
      })
      .sort((a, b) => a.mtimeMs - b.mtimeMs);

    const evictedFiles: Array<string> = [];
    let freedBytes = 0;

    for (const item of entries) {
      if (!policy.verifiedR2Keys.has(item.name)) continue;
      const freeGb = freeGbAt(policy.cacheDir);
      const tooOld = nowMs - item.mtimeMs > maxAgeMs;
      const diskTight = freeGb < policy.minFreeGb;
      if (!tooOld && !diskTight) continue;
      rmSync(item.full, { force: true });
      evictedFiles.push(item.name);
      freedBytes += item.size;
    }

    return {
      evictedFiles,
      freedBytes,
      freeGbAfter: Number(freeGbAt(policy.cacheDir).toFixed(2)),
    };
  });
