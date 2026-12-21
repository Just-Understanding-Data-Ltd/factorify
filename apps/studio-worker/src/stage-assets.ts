import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { Data, Effect } from "effect";
import { sha256Hex } from "@tx-agent-kit/application/control-plane/worker";

class StageAssetsError extends Data.TaggedError("StageAssetsError")<{
  readonly missing: ReadonlyArray<string>;
  readonly empty: ReadonlyArray<string>;
  readonly message: string;
}> {}

interface StagedAssetEntry {
  readonly relativePath: string;
  readonly absolutePath: string;
  readonly bytes: number;
  readonly sha256: string;
}

export const verifyStagedAssets = (
  workDir: string,
  requiredRelativePaths: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<StagedAssetEntry>, StageAssetsError> =>
  Effect.gen(function* () {
    const base = existsSync(workDir) ? realpathSync(workDir) : resolve(workDir);
    const missing: Array<string> = [];
    const empty: Array<string> = [];
    const verified: Array<StagedAssetEntry> = [];

    for (const rel of requiredRelativePaths) {
      const candidate = resolve(base, rel);
      if (!candidate.startsWith(`${base}${sep}`) || !existsSync(candidate)) {
        missing.push(rel);
        continue;
      }
      const realAbs = realpathSync(candidate);
      if (!realAbs.startsWith(`${base}${sep}`)) {
        missing.push(rel);
        continue;
      }
      const st = statSync(realAbs);
      if (!st.isFile() || st.size === 0) {
        empty.push(rel);
        continue;
      }
      const buf = readFileSync(realAbs);
      verified.push({
        relativePath: rel,
        absolutePath: realAbs,
        bytes: st.size,
        sha256: sha256Hex(buf),
      });
    }

    if (missing.length > 0 || empty.length > 0) {
      return yield* new StageAssetsError({
        missing,
        empty,
        message: `Pre-render stageAssets gate failed (missing=${missing.join(",") || "none"}, empty=${empty.join(",") || "none"})`,
      });
    }

    return verified;
  });
