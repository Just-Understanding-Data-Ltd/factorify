import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  registeredContexts,
  repositoryIdentity,
  withSharedLock,
  type WorktreeContext,
} from "./context";
import { check } from "proper-lockfile";
import { Schema } from "effect";
import { causeCode } from "@tx-agent-kit/local-runtime/errors";
import { activeRuntime } from "@tx-agent-kit/local-runtime";
import { assertNativeStopped } from "../native-runtime-lock";
import { readSharedStorage, sharedStorageHealthy } from "./storage";
const exec = promisify(execFile);
const decodeSharedPostgresOwner = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.NullOr(
      Schema.Struct({
        container: Schema.String,
        project: Schema.String,
        root: Schema.String,
      }),
    ),
  ),
);
/** Explicit host operation, never called by worktree stop/remove. */
export async function stopSharedInfrastructure(root: string) {
  return withSharedLock(root, "registry", async (identity) => {
    for (const context of await registeredContexts(root)) {
      if (await activeRuntime(context.root))
        throw new Error(
          "Shared infrastructure is in use by an active worktree",
        );
      if (await check(join(context.root, "state"), { realpath: false }))
        throw new Error(
          "Shared infrastructure is in use by a CLI/setup process",
        );
      await assertNativeStopped(context.root);
    }
    const storage = await readSharedStorage(root);
    let running = false;
    if (storage) {
      try {
        process.kill(storage.pid, 0);
        running = true;
      } catch (error) {
        if (causeCode(error) !== "ESRCH") throw error;
      }
    }
    if (storage && running) {
      if (!(await sharedStorageHealthy(storage)))
        throw new Error("Shared storage ownership/health cannot be proven");
      const command = (
        await exec("ps", ["-p", String(storage.pid), "-o", "command="])
      ).stdout;
      const cwd = (
        await exec("lsof", [
          "-a",
          "-p",
          String(storage.pid),
          "-d",
          "cwd",
          "-Fn",
        ])
      ).stdout
        .split("\n")
        .find((line) => line.startsWith("n"))
        ?.slice(1);
      if (
        !command.includes("/scripts/worktree/storage-server.ts") ||
        !cwd ||
        (await realpath(cwd)) !== identity.primary
      )
        throw new Error("Shared storage process ownership mismatch");
      process.kill(storage.pid, "SIGTERM");
      const deadline = Date.now() + 30000;
      while (true) {
        try {
          process.kill(storage.pid, 0);
        } catch (error) {
          if (causeCode(error) !== "ESRCH") throw error;
          break;
        }
        if (Date.now() > deadline)
          throw new Error("Shared storage is still shutting down");
        await new Promise((done) => setTimeout(done, 100));
      }
    }
    const path = join(identity.shared, "postgres.json");
    const postgres = decodeSharedPostgresOwner(
      await readFile(path, "utf8").catch((error) => {
        if (causeCode(error) === "ENOENT") return "null";
        throw error;
      }),
    );
    if (postgres) {
      const label = (
        await exec("docker", [
          "inspect",
          "--format",
          '{{index .Config.Labels "tx-edge.shared"}}',
          postgres.container,
        ])
      ).stdout.trim();
      if (
        postgres.container !== `tx-edge-shared-${identity.project}` ||
        label !== `${identity.project}:${identity.primary}`
      )
        throw new Error("Shared Postgres ownership mismatch");
      await exec("docker", ["stop", postgres.container]);
    }
    return { stopped: true, dataRetained: true };
  });
}
export async function unregisterWorktree(
  root: string,
  saved?: WorktreeContext,
) {
  const identity = await repositoryIdentity(saved?.primary ?? root);
  const { readWorktreeContext } = await import("./context");
  const context = saved ?? (await readWorktreeContext(root));
  if (context)
    await rm(join(identity.shared, "worktrees", `${context.id}.json`), {
      force: true,
    });
}
