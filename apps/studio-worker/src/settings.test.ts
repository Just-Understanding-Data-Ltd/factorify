import { describe, expect, it } from "vitest";
import { lanesFromEnv, missingR2Settings, r2FromEnv, workerNumbersFromEnv } from "./settings";

describe("R2 from the environment", () => {
  it("names every missing R2 setting so the worker refuses to start", () => {
    expect(missingR2Settings({ R2_BUCKET: "b" })).toEqual(["R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"]);
    expect(
      missingR2Settings({ R2_ACCOUNT_ID: "a", R2_BUCKET: "b", R2_ACCESS_KEY_ID: "c", R2_SECRET_ACCESS_KEY: "d" }),
    ).toEqual([]);
  });

  it("is used only when it is complete", () => {
    const env = { R2_ACCOUNT_ID: "a", R2_BUCKET: "b", R2_ACCESS_KEY_ID: "c", R2_SECRET_ACCESS_KEY: "d" };
    expect(r2FromEnv(env)).toEqual({ accountId: "a", bucket: "b", accessKeyId: "c", secretAccessKey: "d" });
    expect(r2FromEnv({ ...env, R2_BUCKET: "" })).toBeUndefined();
  });
});

describe("lanes from the environment", () => {
  it("are FACTORIFY_LANES, else the built-in ones with the renders asked for", () => {
    expect(lanesFromEnv({ FACTORIFY_LANES: " gpu=1 " }, 3)).toBe("gpu=1");
    expect(lanesFromEnv({ FACTORIFY_LANES: "" }, 5)).toBe("gpu:heavy=1,gpu:light=2,render=5,agent-bridge=4");
  });
});

describe("worker numbers from the environment", () => {
  it("uses the defaults when unset or blank", () => {
    expect(workerNumbersFromEnv({ FACTORIFY_POLL_MS: "" })).toEqual({
      ok: true,
      values: { maxRenderConcurrency: 3, pollIntervalMs: 3000, heartbeatIntervalMs: 15000 },
    });
  });

  it("rejects values that would spin, stall or disable the worker", () => {
    const out = workerNumbersFromEnv({ FACTORIFY_MAX_RENDER: "0", FACTORIFY_POLL_MS: "3s", FACTORIFY_HEARTBEAT_MS: "-5" });
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.invalid).toEqual(["FACTORIFY_MAX_RENDER", "FACTORIFY_POLL_MS", "FACTORIFY_HEARTBEAT_MS"]);
    }
  });
});
