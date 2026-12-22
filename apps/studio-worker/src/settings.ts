/** What a worker reads from its environment. */
import type { WorkerOptions } from "@tx-agent-kit/worker";

type Env = Readonly<Record<string, string | undefined>>;

const WORKER_NUMBERS = [
  { key: "FACTORIFY_POLL_MS", field: "pollIntervalMs", min: 250 },
  { key: "FACTORIFY_HEARTBEAT_MS", field: "heartbeatIntervalMs", min: 1000 },
] as const;

type WorkerNumbers = Record<(typeof WORKER_NUMBERS)[number]["field"], number>;

/**
 * Intervals from the environment. Number("") is 0 and Number("3s") is NaN, which would poll the
 * control plane in a tight loop, so a blank value means the default and anything else must be a
 * whole number at or above its floor.
 */
export const workerNumbersFromEnv = (
  env: Env,
): { readonly ok: true; readonly values: WorkerNumbers } | { readonly ok: false; readonly invalid: ReadonlyArray<string> } => {
  // Defaults, used when a variable is unset or blank.
  const values: WorkerNumbers = { pollIntervalMs: 3000, heartbeatIntervalMs: 15000 };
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

/** What the worker does at once, like "gpu=1,agent=4,render=3"; undefined leaves it to the worker's own choice. */
export const lanesFromEnv = (env: Env): string | undefined => env["FACTORIFY_LANES"]?.trim() || undefined;

/** R2 as the worker's own place for files; undefined unless every setting is there. */
export const r2FromEnv = (env: Env): WorkerOptions["r2"] => {
  const { R2_ACCOUNT_ID: accountId, R2_BUCKET: bucket, R2_ACCESS_KEY_ID: accessKeyId, R2_SECRET_ACCESS_KEY: secretAccessKey } = env;
  return accountId && bucket && accessKeyId && secretAccessKey ? { accountId, bucket, accessKeyId, secretAccessKey } : undefined;
};
