/** A run whose files moved to R2 after it closed, and which a person then sends back to a step that uses one. */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { MediaProvider } from "@factorify/media-core";
import { fakeImage, fakeMedia, fakeVideo, tinyFile } from "@factorify/media-core/testing";
import { generate, step, workflow } from "@factorify/sdk";
import { fakeR2Config, openFakeR2, tempDir } from "@factorify/testing/testing";
import { Effect, Schema } from "effect";
import { expect, it, vi } from "vitest";
import { openLab, pluginOf } from "./testing";

const { content } = tinyFile("image");
const PICTURE = "bytes" in content ? Buffer.from(content.bytes) : undefined;

/** A provider that costs nothing, and what it has read of the files it was given. */
const reader = () => {
  const read: Array<Uint8Array> = [];
  const provider: MediaProvider = {
    id: "fake",
    models: fakeMedia().models,
    answers: "at-once",
    generate: ({ request, read: readReference }) =>
      Effect.gen(function* () {
        for (const reference of request.references) read.push(yield* readReference(reference));
        return tinyFile(request.kind);
      }),
  };
  return { provider, read };
};

// @spec INV-WF-052
it.each(["sends its files", "shares the folder"])("does a step again with a picture that has moved, on a worker that %s", async (how) => {
  const film = workflow("film", { version: 1, input: Schema.Struct({}) }, () =>
    Effect.gen(function* () {
      const still = yield* generate("still", { kind: "image", model: fakeImage, prompt: "A crab" });
      return yield* generate("clip", { kind: "video", model: fakeVideo, prompt: "Tide", durationSec: 4, references: [{ kind: "image", role: "first-frame", artifact: still }] });
    }),
  );
  const { provider, read } = reader();
  const dir = tempDir();
  const artifactsRoot = join(dir, "artifacts");
  const worker = { workflows: [film], media: [provider], queues: { agent: 1 }, ...(how === "shares the folder" ? { artifactsRoot } : {}) };
  const verticals = pluginOf({ id: "films", workflow: film });

  const before = await openLab(verticals, { dir });
  await before.push("films", "run_film");
  await before.work("one", worker);
  await before.until("run_film", "passed");
  const still = (await before.entry("run_film", "still")).artifact;
  expect(still?.uri).toMatch(/^file:\/\//);
  await before.close();

  // The control plane is given R2, and later moves what it had on its disk.
  const r2 = await openFakeR2();
  vi.stubGlobal("fetch", r2.fetch);
  const after = await openLab(verticals, { dir, r2Config: fakeR2Config, config: "[retry]\ninitial_interval_sec = 0\n\n[storage]\nmove_local_files_to_r2 = true\n" });
  await after.moveFiles(new Date(Date.now() + 31 * 86_400_000));
  expect(readdirSync(artifactsRoot)).toEqual([]);
  expect(r2.objects.size).toBe(2);
  const served = await fetch(`${after.base}/v1/artifacts/run_film/${still?.uri.split("/").at(-1)}`);
  expect(Buffer.from(await served.arrayBuffer())).toEqual(PICTURE);

  await after.post("/v1/runs/run_film/resume", { fromStage: "clip" });
  await after.work("two", worker);
  await after.until("run_film", "passed");
  expect(read.map((bytes) => Buffer.from(bytes))).toEqual([PICTURE, PICTURE]);
  expect((await after.entry("run_film", "still")).artifact?.uri).toBe(still?.uri);
  expect(existsSync(join(artifactsRoot, "run_film", "attempt-1"))).toBe(false);
}, 60_000);

it("reads back what the control plane keeps in R2, on a worker that has no R2 settings", async () => {
  const film = workflow("film", { version: 1, input: Schema.Struct({}) }, () =>
    Effect.gen(function* () {
      const still = yield* generate("still", { kind: "image", model: fakeImage, prompt: "A crab" });
      return yield* generate("clip", { kind: "video", model: fakeVideo, prompt: "Tide", durationSec: 4, references: [{ kind: "image", role: "first-frame", artifact: still }] });
    }),
  );
  const { provider, read } = reader();
  const r2 = await openFakeR2();
  vi.stubGlobal("fetch", r2.fetch);
  const lab = await openLab(pluginOf({ id: "films", workflow: film }), { r2Config: fakeR2Config });
  await lab.push("films", "run_film");
  await lab.work("one", { workflows: [film], media: [provider], queues: { agent: 1 } });
  await lab.until("run_film", "passed");
  expect((await lab.entry("run_film", "still")).artifact?.uri).toMatch(/^r2:/);
  expect(read.map((bytes) => Buffer.from(bytes))).toEqual([PICTURE]);
}, 60_000);

const Finished = Schema.fromJsonString(
  Schema.Struct({
    run: Schema.Struct({ final_artifact_uri: Schema.NullOr(Schema.String) }),
    artifacts: Schema.Array(Schema.Struct({ uri: Schema.String })),
  }),
);

// @spec INV-WF-052
it("ends again with a file that has moved, and records it once, where it is", async () => {
  const poster = workflow("poster", { version: 1, input: Schema.Struct({}) }, () =>
    Effect.gen(function* () {
      const still = yield* generate("still", { kind: "image", model: fakeImage, prompt: "A crab" });
      yield* step("check", Effect.succeed("fine"));
      return still;
    }),
  );
  const r2 = await openFakeR2();
  vi.stubGlobal("fetch", r2.fetch);
  const dir = tempDir();
  const verticals = pluginOf({ id: "posters", workflow: poster });
  const worker = { workflows: [poster], media: [fakeMedia()], queues: { agent: 1 } };
  const before = await openLab(verticals, { dir });
  await before.push("posters", "run_poster");
  await before.work("one", worker);
  await before.until("run_poster", "passed");
  await before.close();

  const lab = await openLab(verticals, { dir, r2Config: fakeR2Config, config: "[retry]\ninitial_interval_sec = 0\n\n[storage]\nmove_local_files_to_r2 = true\n" });
  const finished = async () => Schema.decodeSync(Finished)(await (await fetch(`${lab.base}/v1/runs/run_poster`)).text());
  await lab.moveFiles(new Date(Date.now() + 31 * 86_400_000));
  const moved = await finished();
  expect(moved.run.final_artifact_uri).toMatch(/^r2:/);
  expect(moved.artifacts.map(({ uri }) => uri)).toEqual([moved.run.final_artifact_uri]);

  await lab.post("/v1/runs/run_poster/resume", { fromStage: "check" });
  await lab.work("two", worker);
  await lab.until("run_poster", "passed");
  expect(await finished()).toEqual(moved);
}, 60_000);
