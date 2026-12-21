import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, open } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { Option, Schema } from "effect";
import { storageProcessEnvironment } from "@tx-agent-kit/local-runtime";
import { causeCode } from "@tx-agent-kit/local-runtime/errors";
import {
  ensureWorktreeContext,
  readWorktreeContext,
  repositoryIdentity,
  withSharedLock,
} from "./context";
const SharedStorageSchema = Schema.Struct({
  pid: Schema.Number,
  root: Schema.String,
  project: Schema.String,
  url: Schema.String,
  source: Schema.String,
});
export type SharedStorage = typeof SharedStorageSchema.Type;
const decodeSharedStorage = Schema.decodeSync(Schema.fromJsonString(SharedStorageSchema));
const decodeHealth = Schema.decodeUnknownOption(
  Schema.Struct({
    service: Schema.String,
    protocol: Schema.Number,
    project: Schema.String,
    root: Schema.String,
    pid: Schema.Number,
  }),
);
export async function readSharedStorage(
  root: string,
): Promise<SharedStorage | undefined> {
  const identity = await repositoryIdentity(root);
  let value: SharedStorage;
  try {
    value = decodeSharedStorage(
      await readFile(join(identity.shared, "storage.json"), "utf8"),
    );
  } catch (error) {
    if (causeCode(error) === "ENOENT") return;
    throw error;
  }
  if (
    value.root !== identity.primary ||
    value.project !== identity.project ||
    !Number.isInteger(value.pid) ||
    value.pid <= 1 ||
    new URL(value.url).hostname !== "127.0.0.1"
  )
    throw new Error("Invalid shared storage ownership");
  return value;
}
export async function sharedStorageHealthy(value: SharedStorage) {
  try {
    const result = await fetch(new URL("/health", value.url), {
      signal: AbortSignal.timeout(1500),
    });
    const health = Option.getOrUndefined(decodeHealth(await result.json()));
    return (
      result.ok &&
      health !== undefined &&
      health.service === "tx-worktree-storage" &&
      health.protocol === 1 &&
      health.project === value.project &&
      health.root === value.root &&
      health.pid === value.pid
    );
  } catch {
    return false;
  }
}
export async function ensureSharedStorage(root: string, removing = false) {
  const context = removing
    ? await readWorktreeContext(root)
    : await ensureWorktreeContext(root);
  if (!context) throw new Error("Missing worktree storage ownership");
  return withSharedLock(root, "storage", async (identity) => {
    const existing = await readSharedStorage(root);
    if (existing && (await sharedStorageHealthy(existing)))
      return { ...existing, context };
    if (existing) {
      try {
        process.kill(existing.pid, 0);
        throw new Error(
          "Shared storage process is alive but unhealthy; inspect it before restarting",
        );
      } catch (error) {
        if (causeCode(error) !== "ESRCH") throw error;
      }
    }
    const log = await open(join(identity.shared, "storage.log"), "a", 0o600);
    const primaryServer = join(identity.primary, "scripts/worktree/storage-server.ts");
    const primaryTsx = join(identity.primary, "node_modules/tsx/dist/loader.mjs");
    const serverEntry = existsSync(primaryServer)
      ? primaryServer
      : fileURLToPath(new URL("./storage-server.ts", import.meta.url));
    const tsxLoader = existsSync(primaryTsx)
      ? primaryTsx
      : fileURLToPath(import.meta.resolve("tsx"));
    const child = spawn(
      process.execPath,
      [
        "--import",
        tsxLoader,
        serverEntry,
        identity.primary,
        existing ? new URL(existing.url).port : "0",
      ],
      {
        cwd: identity.primary,
        detached: true,
        stdio: ["ignore", log.fd, log.fd],
        env: storageProcessEnvironment(process.env),
      },
    );
    let spawnError: Error | undefined;
    child.once("error", (error) => {
      spawnError = error;
    });
    child.unref();
    await log.close();
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline) {
      if (spawnError) throw spawnError;
      const value = await readSharedStorage(root);
      if (
        value &&
        value.pid === child.pid &&
        (await sharedStorageHealthy(value))
      )
        return { ...value, context };
      if (child.exitCode !== null)
        throw new Error(
          "Shared storage startup failed; inspect state/shared/storage.log in the primary checkout",
        );
      await new Promise((done) => setTimeout(done, 100));
    }
    if (child.pid) process.kill(child.pid, "SIGTERM");
    throw new Error(
      "Shared storage readiness timed out; inspect state/shared/storage.log in the primary checkout",
    );
  });
}
export async function localStorageEnvironment(root: string) {
  const storage = await ensureSharedStorage(root);
  return {
    WORKTREE_ID: storage.context.id,
    LOCAL_STORAGE_URL: storage.url,
    LOCAL_STORAGE_TOKEN: storage.context.token,
  };
}
export async function clearWorktreeStorage(root: string) {
  const context = await readWorktreeContext(root);
  if (!context || !(await readSharedStorage(root))) return;
  const storage = await ensureSharedStorage(root, true);
  const result = await fetch(new URL("/clear", storage.url), {
    method: "POST",
    headers: { authorization: `Bearer ${context.token}` },
    signal: AbortSignal.timeout(60000),
  });
  if (!result.ok)
    throw new Error(
      "Worktree storage cleanup failed; resources retained for retry",
    );
}
