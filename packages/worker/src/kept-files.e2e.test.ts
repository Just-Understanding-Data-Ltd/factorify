/** That each file a run's journal names is on the disk, whole and under its name, before the journal names it. */
import { join } from "node:path";
import { fakeImage, fakeMedia } from "@factorify/media-core/testing";
import { ArtifactSchema, command, generate, publishFile, step, workflow } from "@factorify/sdk";
import { type DiskWork, keptIn } from "@factorify/testing/disk/testing";
import { Effect, Schema } from "effect";
import { describe, expect, it, vi } from "vitest";
import { node, openLab, pluginOf } from "./testing";

/** What the control plane and the worker have the disk do, in order. */
const did = vi.hoisted((): DiskWork => []);
vi.mock("node:fs/promises", async (original) => (await import("@factorify/testing/disk/testing")).notedFsPromises(await original(), did));
vi.mock("node:fs", async (original) => (await import("@factorify/testing/disk/testing")).notedFs(await original(), did));

const page = workflow("page", { version: 1, input: Schema.Struct({}) }, () =>
  Effect.as(step("draw", { success: ArtifactSchema }, Effect.andThen(command(node(`fs.writeFileSync("page.png","a picture")`)), publishFile("page.png"))), "# A page"),
);

describe("a file that a run's journal names", () => {
  // @spec INV-DUR-034
  it.each(["the worker copies into the shared folder", "the worker sends to the control plane"])("is written through to the disk before it has its name, and its name after it, when %s", async (how) => {
    did.length = 0;
    const lab = await openLab(pluginOf({ id: "pages", workflow: page }));
    await lab.push("pages", "run_page");
    await lab.work("one", { workflows: [page], queues: { agent: 1 }, ...(how.includes("shared") ? { artifactsRoot: join(lab.dir, "artifacts") } : {}) });
    await lab.until("run_page", "passed");
    // What the step made, and the text that the workflow returned.
    const kept = keptIn(did, "/run_page/");
    expect(kept.map(({ name }) => name)).toEqual([expect.stringMatching(/^draw-page-.*\.png$/), "page.md"]);
    expect(kept.map(({ isSafe }) => isSafe)).toEqual([true, true]);
  }, 60_000);

  // The note of a paid job names the file on the worker's disk. Without the file the job is paid for again.
  // @spec INV-DUR-034
  it("is written through as soon as a provider was paid for it", async () => {
    did.length = 0;
    const draw = workflow("draw", { version: 1, input: Schema.Struct({}) }, () => Effect.as(generate("still", { kind: "image", model: fakeImage, prompt: "A crab" }), "drawn"));
    const lab = await openLab(pluginOf({ id: "drawings", workflow: draw }));
    await lab.push("drawings", "run_draw");
    await lab.work("one", { workflows: [draw], media: [fakeMedia()], queues: { agent: 1 } });
    await lab.until("run_draw", "passed");
    expect(keptIn(did, "/media/run_draw-still-")).toMatchObject([{ isSafe: true }]);
  }, 60_000);
});
