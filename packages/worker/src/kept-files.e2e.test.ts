/** That each file a run's journal names is on the disk, whole and under its name, before the journal names it. */
import { basename, dirname, join } from "node:path";
import { fakeImage, fakeMedia } from "@factorify/media-core/testing";
import { ArtifactSchema, command, generate, publishFile, step, workflow } from "@factorify/sdk";
import { Effect, Schema } from "effect";
import { describe, expect, it, vi } from "vitest";
import { e2e, node } from "./testing";

/** What the control plane and the worker have the disk do, in order. */
const disk = vi.hoisted((): { readonly did: Array<readonly ["write through" | "name", string]> } => ({ did: [] }));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return {
    ...real,
    open: async (...args: Parameters<typeof real.open>) => {
      const file = await real.open(...args);
      const sync = file.sync.bind(file);
      file.sync = () => sync().then(() => void disk.did.push(["write through", String(args[0])]));
      return file;
    },
  };
});
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  const opened = new Map<number, string>();
  return {
    ...real,
    openSync: (...args: Parameters<typeof real.openSync>) => {
      const file = real.openSync(...args);
      opened.set(file, String(args[0]));
      return file;
    },
    fsyncSync: (file: number) => {
      real.fsyncSync(file);
      disk.did.push(["write through", opened.get(file) ?? "?"]);
    },
    renameSync: (from: string, to: string) => {
      real.renameSync(from, to);
      disk.did.push(["name", `${from} ${to}`]);
    },
  };
});

const { pluginOf, openLab } = e2e();

const page = workflow("page", { version: 1, input: Schema.Struct({}) }, () =>
  Effect.as(step("draw", { success: ArtifactSchema }, Effect.andThen(command(node(`fs.writeFileSync("page.png","a picture")`)), publishFile("page.png"))), "# A page"),
);

describe("a file that a run's journal names", () => {
  // @spec INV-DUR-034
  it.each(["the worker copies into the shared folder", "the worker sends to the control plane"])("is written through to the disk before it has its name, and its name after it, when %s", async (how) => {
    disk.did.length = 0;
    const lab = await openLab(pluginOf({ id: "pages", workflow: page }));
    await lab.push("pages", "run_page");
    await lab.work("one", { workflows: [page], queues: { agent: 1 }, ...(how.includes("shared") ? { artifactsRoot: join(lab.dir, "artifacts") } : {}) });
    await lab.until("run_page", "passed");
    const named = disk.did.flatMap(([what, paths], index) => {
      const [from = "", to = ""] = what === "name" ? paths.split(" ") : [];
      return to.includes("/run_page/") ? [{ name: basename(to), before: disk.did[index - 1], after: disk.did[index + 1], from, folder: dirname(to) }] : [];
    });
    // What the step made, and the text that the workflow returned.
    expect(named.map(({ name }) => name)).toEqual([expect.stringMatching(/^draw-page-.*\.png$/), "page.md"]);
    for (const { before, after, from, folder } of named) {
      expect([before, after]).toEqual([["write through", from], ["write through", folder]]);
    }
  }, 60_000);

  // The note of a paid job names the file on the worker's disk. Without the file the job is paid for again.
  // @spec INV-DUR-034
  it("is written through as soon as a provider was paid for it", async () => {
    disk.did.length = 0;
    const draw = workflow("draw", { version: 1, input: Schema.Struct({}) }, () => Effect.as(generate("still", { kind: "image", model: fakeImage, prompt: "A crab" }), "drawn"));
    const lab = await openLab(pluginOf({ id: "drawings", workflow: draw }));
    await lab.push("drawings", "run_draw");
    await lab.work("one", { workflows: [draw], media: [fakeMedia()], queues: { agent: 1 } });
    await lab.until("run_draw", "passed");
    const index = disk.did.findIndex(([what, paths]) => what === "name" && paths.includes("/media/run_draw-still-"));
    const [from = "", to = ""] = disk.did[index]?.[1].split(" ") ?? [];
    expect(to).toMatch(/\.png$/);
    expect([disk.did[index - 1], disk.did[index + 1]]).toEqual([["write through", from], ["write through", dirname(to)]]);
  }, 60_000);
});
