/**
 * Runs once before the tests, however they are started: vitest.config.ts names it. Test runs that are killed and
 * worktrees that are deleted leave servers behind, so the tests stop those, at most once an hour.
 */
import { statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describeServer, reapServers } from "./servers.ts";
import { git } from "./worktree.ts";

export const reapBeforeTests = async (cwd: string, env: Readonly<Record<string, string | undefined>>): Promise<void> => {
  if (env["CI"] || env["FACTORIFY_KEEP_SERVERS"]) return;
  try {
    // All worktrees share this folder, and so the hour.
    const marker = join(git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"), "factorify-servers-reaped");
    const last = statSync(marker, { throwIfNoEntry: false })?.mtimeMs ?? 0;
    if (Date.now() - last < 3_600_000) return;
    writeFileSync(marker, "");
    for (const { server, why } of await reapServers(cwd)) console.log(`Stopped the ${describeServer(server)}: ${why}.`);
  } catch (error) {
    console.warn(`Could not look for servers that are left over: ${error instanceof Error ? error.message : String(error)}`);
  }
};

export default (): Promise<void> => reapBeforeTests(process.cwd(), process.env);
