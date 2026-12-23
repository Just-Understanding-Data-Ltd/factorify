import { expect, it } from "vitest";
import { missingR2Settings, r2FromEnv } from "./r2-env";

const env = { R2_ACCOUNT_ID: "a", R2_BUCKET: "b", R2_ACCESS_KEY_ID: "c", R2_SECRET_ACCESS_KEY: "d" };

it("uses R2 from the environment only when every setting is there", () => {
  expect(r2FromEnv(env)).toEqual({ accountId: "a", bucket: "b", accessKeyId: "c", secretAccessKey: "d" });
  for (const name of Object.keys(env)) expect(r2FromEnv({ ...env, [name]: "" }), name).toBeUndefined();
});

it("names the settings that are missing when only some are there", () => {
  expect(missingR2Settings({})).toEqual([]);
  expect(missingR2Settings(env)).toEqual([]);
  expect(missingR2Settings({ ...env, R2_BUCKET: undefined })).toEqual(["R2_BUCKET"]);
  expect(missingR2Settings({ R2_ACCESS_KEY_ID: "c", R2_ACCOUNT_ID: "" })).toEqual(["R2_ACCOUNT_ID", "R2_BUCKET", "R2_SECRET_ACCESS_KEY"]);
});
