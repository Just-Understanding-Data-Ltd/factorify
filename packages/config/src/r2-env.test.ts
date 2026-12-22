import { expect, it } from "vitest";
import { r2FromEnv } from "./r2-env";

it("uses R2 from the environment only when every setting is there", () => {
  const env = { R2_ACCOUNT_ID: "a", R2_BUCKET: "b", R2_ACCESS_KEY_ID: "c", R2_SECRET_ACCESS_KEY: "d" };
  expect(r2FromEnv(env)).toEqual({ accountId: "a", bucket: "b", accessKeyId: "c", secretAccessKey: "d" });
  for (const name of Object.keys(env)) expect(r2FromEnv({ ...env, [name]: "" }), name).toBeUndefined();
});
