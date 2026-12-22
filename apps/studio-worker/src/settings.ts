/** What a worker reads from its environment. */
import type { WorkerOptions } from "@tx-agent-kit/worker";

type Env = Readonly<Record<string, string | undefined>>;

/** R2 settings that are not there. The built-in render path publishes only to R2, so a worker missing one does not take its runs. */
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
export const lanesFromEnv = (env: Env, maxRenderConcurrency: number): string =>
  env["FACTORIFY_LANES"]?.trim() || `gpu:heavy=1,gpu:light=2,render=${maxRenderConcurrency},agent-bridge=4`;

/** R2 as the worker's own place for files; undefined unless every setting is there. */
export const r2FromEnv = (env: Env): WorkerOptions["r2"] => {
  const { R2_ACCOUNT_ID: accountId, R2_BUCKET: bucket, R2_ACCESS_KEY_ID: accessKeyId, R2_SECRET_ACCESS_KEY: secretAccessKey } = env;
  return accountId && bucket && accessKeyId && secretAccessKey ? { accountId, bucket, accessKeyId, secretAccessKey } : undefined;
};
