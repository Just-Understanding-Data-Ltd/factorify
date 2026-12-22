import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

/** Folders untouched for a week are removed: long enough to recover a failed upload by hand. */
export const SCRATCH_MAX_AGE_MS = 7 * 24 * 3600 * 1000;

const MAX_DEPTH = 4;

/** Newest modification time anywhere in a folder, to a bounded depth. */
const newestMtimeMs = (path: string, depth: number): number => {
  const stat = statSync(path);
  if (!stat.isDirectory() || depth >= MAX_DEPTH) return stat.mtimeMs;
  let newest = stat.mtimeMs;
  for (const entry of readdirSync(path)) {
    newest = Math.max(newest, newestMtimeMs(join(path, entry), depth + 1));
  }
  return newest;
};

/**
 * Remove job folders and agent workspaces under each root that nothing has touched for
 * maxAgeMs. Job folders kept after a failed R2 upload and agent workspaces are
 * otherwise never removed. Loose files and missing roots are left alone. Returns the
 * removed paths; a folder that cannot be read or removed is skipped.
 */
export const sweepStaleScratch = (
  roots: ReadonlyArray<string>,
  maxAgeMs: number,
  now: number,
): ReadonlyArray<string> => {
  const removed: Array<string> = [];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const path = join(root, entry.name);
      try {
        if (now - newestMtimeMs(path, 0) > maxAgeMs) {
          rmSync(path, { recursive: true, force: true });
          removed.push(path);
        }
      } catch {
        // A folder that vanished or cannot be read is left for the next sweep.
      }
    }
  }
  return removed;
};
