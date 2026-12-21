// Test-only. Platform binding normalization and lifetime are owned by test-setup.ts.
import { env as platformEnv } from "cloudflare:workers";
import { openDatabaseEnv } from "./driver";

let active = openDatabaseEnv(platformEnv);
let disposed = false;

export const env = { ...active.env };

export const databaseTestRuntime = {
  env,
  ensureOpen() {
    if (!disposed) return;
    active = openDatabaseEnv(platformEnv);
    Object.assign(env, active.env);
    disposed = false;
  },
  async dispose() {
    if (disposed) return;
    disposed = true;
    await active.dispose();
  },
};
