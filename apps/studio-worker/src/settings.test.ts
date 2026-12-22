import { describe, expect, it } from "vitest";
import { lanesFromEnv, r2FromEnv, workerNumbersFromEnv } from "./settings";

it("uses R2 from the environment only when every setting is there", () => {
  const env = { R2_ACCOUNT_ID: "a", R2_BUCKET: "b", R2_ACCESS_KEY_ID: "c", R2_SECRET_ACCESS_KEY: "d" };
  expect(r2FromEnv(env)).toEqual({ accountId: "a", bucket: "b", accessKeyId: "c", secretAccessKey: "d" });
  for (const name of Object.keys(env)) expect(r2FromEnv({ ...env, [name]: "" }), name).toBeUndefined();
});

it("takes its lanes from FACTORIFY_LANES, and leaves them to the worker when that is blank", () => {
  expect(lanesFromEnv({ FACTORIFY_LANES: " gpu=1 " })).toBe("gpu=1");
  expect(lanesFromEnv({ FACTORIFY_LANES: " " })).toBeUndefined();
});

describe("worker numbers from the environment", () => {
  it("uses the defaults when unset or blank", () => {
    expect(workerNumbersFromEnv({ FACTORIFY_POLL_MS: "" })).toEqual({ ok: true, values: { pollIntervalMs: 3000, heartbeatIntervalMs: 15000 } });
  });

  it("rejects values that would spin, stall or disable the worker", () => {
    for (const [poll, heartbeat] of [["3s", "-5"], ["0", "999"]] as const) {
      expect(workerNumbersFromEnv({ FACTORIFY_POLL_MS: poll, FACTORIFY_HEARTBEAT_MS: heartbeat })).toEqual({
        ok: false,
        invalid: ["FACTORIFY_POLL_MS", "FACTORIFY_HEARTBEAT_MS"],
      });
    }
  });
});
