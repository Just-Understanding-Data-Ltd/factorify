/** What a worker reads from its environment. */
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lane, parseLanes } from "@tx-agent-kit/application/control-plane/worker";
import type { WorkerRuntimeConfig } from "./executors";

type Env = Readonly<Record<string, string | undefined>>;

/** R2 settings the worker needs to publish a run made without a stage plan; a worker missing one claims only planned runs. */
export const missingR2Settings = (env: Env): ReadonlyArray<string> =>
  ["R2_ACCOUNT_ID", "R2_BUCKET", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"].filter((key) => !env[key]);

const WORKER_NUMBERS = [
  { key: "FACTORIFY_MAX_RENDER", field: "maxRenderConcurrency", min: 1 },
  { key: "FACTORIFY_POLL_MS", field: "pollIntervalMs", min: 250 },
  { key: "FACTORIFY_HEARTBEAT_MS", field: "heartbeatIntervalMs", min: 1000 },
] as const;

type WorkerNumbers = Record<(typeof WORKER_NUMBERS)[number]["field"], number>;

/**
 * Concurrency and intervals from the environment. Number("") is 0 and Number("3s") is NaN,
 * which would poll the control plane in a tight loop or never claim, so a blank value means
 * the default and anything else must be a whole number at or above its floor.
 */
export const workerNumbersFromEnv = (
  env: Env,
): { readonly ok: true; readonly values: WorkerNumbers } | { readonly ok: false; readonly invalid: ReadonlyArray<string> } => {
  // Defaults, used when a variable is unset or blank.
  const values: WorkerNumbers = { maxRenderConcurrency: 3, pollIntervalMs: 3000, heartbeatIntervalMs: 15000 };
  const invalid: Array<string> = [];
  for (const spec of WORKER_NUMBERS) {
    const raw = env[spec.key]?.trim();
    if (!raw) continue;
    const n = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
    if (Number.isSafeInteger(n) && n >= spec.min) {
      values[spec.field] = n;
    } else {
      invalid.push(spec.key);
    }
  }
  return invalid.length > 0 ? { ok: false, invalid } : { ok: true, values };
};

/**
 * What the worker does at once, from FACTORIFY_LANES ("gpu=1,agent=4,render=3"). Without it: the
 * built-in capabilities, with FACTORIFY_MAX_RENDER renders.
 */
export const lanesFromEnv = (
  env: Env,
  maxRenderConcurrency: number,
): ReturnType<typeof parseLanes> => {
  const text = env["FACTORIFY_LANES"]?.trim();
  return text
    ? parseLanes(text)
    : { ok: true, lanes: [lane("gpu:heavy", 1), lane("gpu:light", 2), lane("render", maxRenderConcurrency), lane("agent-bridge", 4)] };
};

export const defaultRuntime: WorkerRuntimeConfig = {
  remotionCacheDir: join(tmpdir(), "factorify-remotion-cache"),
  scratchDir: join(tmpdir(), "factorify-worker-jobs"),
};

/** Where files go and what the built-in render path may use. */
export const runtimeFromEnv = (env: Env): WorkerRuntimeConfig => ({
  ...defaultRuntime,
  ...(env["FACTORIFY_ARTIFACTS_ROOT"] ? { artifactsRoot: env["FACTORIFY_ARTIFACTS_ROOT"] } : {}),
  ...(env["ELEVENLABS_API_KEY"] ? { elevenLabsApiKey: env["ELEVENLABS_API_KEY"] } : {}),
  ...(env["R2_ACCOUNT_ID"] ? { r2AccountId: env["R2_ACCOUNT_ID"] } : {}),
  ...(env["R2_BUCKET"] ? { r2Bucket: env["R2_BUCKET"] } : {}),
  ...(env["R2_ACCESS_KEY_ID"] ? { r2AccessKeyId: env["R2_ACCESS_KEY_ID"] } : {}),
  ...(env["R2_SECRET_ACCESS_KEY"] ? { r2SecretAccessKey: env["R2_SECRET_ACCESS_KEY"] } : {}),
});
