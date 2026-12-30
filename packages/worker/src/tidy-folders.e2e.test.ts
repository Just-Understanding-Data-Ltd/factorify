/** The folders that config.toml names, end to end: a real control plane that reads them, a real worker that tidies, and an R2 on localhost. */
import { existsSync, lutimesSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { workflow } from "@factorify/sdk";
import { fakeR2Config, openFakeR2, tempDir } from "@factorify/testing/testing";
import { Effect, Schema } from "effect";
import { expect, it, vi } from "vitest";
import { openLab, pluginOf } from "./testing";

const Config = Schema.fromJsonString(Schema.Struct({ config: Schema.Record(Schema.String, Schema.Json), warnings: Schema.Array(Schema.Struct({ setting: Schema.String })) }));

const nothing = workflow("nothing", { version: 1, input: Schema.Struct({}) }, () => Effect.succeed("done"));

// @spec INV-WF-191
it("has every worker tidy what config.toml names, by way of the bucket where it says so, and leaves what a rule spares", async () => {
  const r2 = await openFakeR2();
  vi.stubGlobal("fetch", r2.fetch);
  const data = join(tempDir(), "data");
  const old = new Date(Date.now() - 40 * 24 * 3600 * 1000);
  for (const file of ["downloads/old/a.mp4", "downloads/kept/KEEP", "downloads/.hidden/a", "cache/clips/.partial-1/a", "cache/clips/whole/a", "renders/october/film.mp4", "renders/loose.mp4"]) {
    mkdirSync(dirname(join(data, file)), { recursive: true });
    writeFileSync(join(data, file), file);
  }
  for (const each of readdirSync(data, { recursive: true, encoding: "utf8" }).reverse()) lutimesSync(join(data, each), old, old);
  mkdirSync(join(data, "downloads/new"));

  const config = [
    "[retry]",
    "initial_interval_sec = 0",
    "",
    "[[tidy_folders]]",
    `path = "${join(data, "downloads")}"`,
    "older_than_hours = 24",
    "",
    "[[tidy_folders]]",
    `path = "${join(data, "cache")}"`,
    "older_than_days = 1",
    'prefix = ".partial-"',
    "depth = 2",
    "",
    "[[tidy_folders]]",
    `path = "${join(data, "renders")}"`,
    "older_than_days = 30",
    'how = "archive"',
    'as = "renders/2026"',
    "",
    "[[tidy_folders]]",
    'path = "/"',
    "older_than_days = 1",
  ].join("\n");
  const lab = await openLab(pluginOf({ id: "nothings", workflow: nothing }), { r2Config: fakeR2Config, config });
  await lab.work("one", { workflows: [nothing], queues: { agent: 1 }, tidyIntervalMs: 100, r2: fakeR2Config });

  await vi.waitFor(() => expect(existsSync(join(data, "renders/october"))).toBe(false), { timeout: 20_000, interval: 50 });
  await vi.waitFor(() => expect(readdirSync(join(data, "downloads")).sort()).toEqual([".hidden", "kept", "new"]), { timeout: 20_000, interval: 50 });
  expect(readdirSync(join(data, "cache/clips"))).toEqual(["whole"]);
  expect(readdirSync(join(data, "renders"))).toEqual(["loose.mp4"]);
  expect(r2.objects.get("folders/renders/2026/october/film.mp4")?.toString()).toBe("renders/october/film.mp4");
  expect(r2.objects.has("folders/renders/2026/october.manifest.json")).toBe(true);

  // The settings that anyone with the workbench may read name no folder of a machine.
  const { config: shown, warnings } = Schema.decodeSync(Config)(await (await fetch(`${lab.base}/v1/config`)).text());
  expect(Object.keys(shown)).not.toContain("tidyFolders");
  expect(JSON.stringify(shown)).not.toContain(data);
  // The rule that could not be used is named, and did nothing.
  expect(warnings.map(({ setting }) => setting)).toEqual(["tidy_folders.path"]);
}, 60_000);
