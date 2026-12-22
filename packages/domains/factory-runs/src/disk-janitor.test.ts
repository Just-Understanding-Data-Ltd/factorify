import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { expect, it } from "vitest";
import { enforceLocalFinalCachePolicy } from "./disk-janitor";

it("evicts only old files that R2 is known to have", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factorify-cache-"));
  try {
    const twentyDaysAgo = new Date(Date.now() - 20 * 86_400_000);
    for (const name of ["old-backed-up.mp4", "old-not-backed-up.mp4", "new-backed-up.mp4"]) {
      writeFileSync(join(dir, name), "video-bytes");
      if (name.startsWith("old")) utimesSync(join(dir, name), twentyDaysAgo, twentyDaysAgo);
    }
    const { evictedFiles } = await Effect.runPromise(
      enforceLocalFinalCachePolicy({ cacheDir: dir, minFreeGb: 1, maxAgeDays: 14, verifiedR2Keys: new Set(["old-backed-up.mp4", "new-backed-up.mp4"]) }),
    );
    expect(evictedFiles).toEqual(["old-backed-up.mp4"]);
    expect(existsSync(join(dir, "old-not-backed-up.mp4"))).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
