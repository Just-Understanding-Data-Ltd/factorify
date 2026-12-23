import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { run, tempDir } from "@factorify/testing/testing";
import { Effect } from "effect";
import { expect, it } from "vitest";
import { createConfigStore } from "./config-store";

const open = async (toml?: string) => {
  const path = join(tempDir(), "config.toml");
  if (toml !== undefined) writeFileSync(path, toml);
  return { path, store: await run(createConfigStore(path)) };
};

it("switches pacing in config.toml and for the next run at once, and leaves other edits to the next start", async () => {
  const { path, store } = await open("[spend]\nenforced = false\n");
  writeFileSync(path, "# mine\n[spend]\nenforced = true\n[provider_pacing]\nreserve_floor_pct = 30\n");
  await run(store.setProviderPacing(true));
  expect(readFileSync(path, "utf8")).toBe("# mine\n[spend]\nenforced = true\n[provider_pacing]\nenabled = true\nreserve_floor_pct = 30\n");
  expect(store.getConfig()).toMatchObject({ spend: { enforced: false }, providerPacing: { enabled: true, reserveFloorPct: 5 } });
  expect(store.isOutdated()).toBe(true);
  await run(store.setProviderPacing(false));
  expect(store.getConfig().providerPacing.enabled).toBe(false);
});

it("leaves pacing as it was when config.toml cannot be written, and says why", async () => {
  const { path, store } = await open();
  rmSync(path);
  mkdirSync(path);
  const refusal = await run(Effect.flip(store.setProviderPacing(true)));
  expect(refusal.code).toBe("external_error");
  expect(refusal.message).toMatch(/^Pacing stays off, because config\.toml cannot be written: .*EISDIR/);
  expect(store.getConfig().providerPacing.enabled).toBe(false);
});
