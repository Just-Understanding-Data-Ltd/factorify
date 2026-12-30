/** A worker that its control plane tells of folders to tidy, with the claim loop running and an R2 on localhost. */
import { existsSync, lutimesSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { workerQueue } from "@factorify/application/control-plane/worker";
import type { TidyFolder } from "@factorify/config";
import { runWorkflow } from "@factorify/sdk/engine";
import { fakeR2Config, openFakeR2, tempDir } from "@factorify/testing/testing";
import { Effect, Logger } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeControlPlaneClient } from "./client";
import { fakeControlPlane, registryWith, tea } from "./testing";
import { startWorker, type WorkerLoopOptions } from "./worker-loop";

const stopping: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of stopping.splice(0)) await stop();
});

const until = (check: () => void) => vi.waitFor(check, { timeout: 10_000, interval: 20 });

/** A folder of this machine with these files in it, all last written to so many days ago. */
const folderWith = (daysAgo: number, ...files: ReadonlyArray<string>) => {
  const root = join(tempDir(), "data");
  const put = (...more: ReadonlyArray<string>) => {
    const at = new Date(Date.now() - daysAgo * 24 * 3600 * 1000);
    for (const file of more) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), file);
    }
    for (const file of more) for (let each = join(root, file); each !== root; each = dirname(each)) lutimesSync(each, at, at);
  };
  put(...files);
  return { root, put };
};

/** A worker whose control plane names these folders each time it is asked about run folders. */
const workerToldOf = async (tidy: ReadonlyArray<TidyFolder> | undefined, options: Partial<WorkerLoopOptions> = {}) => {
  const advice = { remove: [], toMakeRoom: [], idleDays: 7, lowFreeGb: 0, minFreeGb: 0, ...(tidy === undefined ? {} : { tidy: tidy.map((rule) => ({ ...rule })) }) };
  const cp = await fakeControlPlane((operation) => (operation === "run-folders" ? { body: advice } : undefined));
  const client = makeControlPlaneClient({ baseUrl: cp.url, bearerToken: "t", workerId: "w1" });
  const told: Array<string> = [];
  const worker = await Effect.runPromise(
    startWorker({
      client,
      register: client.register({ hostSlug: "studio", name: "Studio", capabilities: [] }),
      controlPlaneUrl: cp.url,
      workerId: "w1",
      hostSlug: "studio",
      queues: [workerQueue("agent", 1)],
      capabilities: [],
      workflows: await registryWith(tea),
      runWorkflow,
      pollIntervalMs: 50,
      heartbeatIntervalMs: 60_000,
      shutdownGraceMs: 200,
      tidyIntervalMs: 30,
      runtime: {},
      ...options,
    }).pipe(Effect.provide(Logger.layer([Logger.make(({ message }) => void told.push(String(message)))]))),
  );
  stopping.push(() => Effect.runPromise(worker.stop()));
  return { told, asked: () => cp.sent("run-folders").length };
};

const rule = (over: Partial<TidyFolder> & Pick<TidyFolder, "path">): TidyFolder => ({ olderThanHours: 24, how: "remove", as: "data", prefix: "", depth: 1, ...over });

describe("a worker that is told of folders to tidy", () => {
  // @spec INV-WF-191
  it("tidies them each time it asks about its run folders, with no schedule of their own", async () => {
    const { root, put } = folderWith(3, "downloads/old/a.mp4", "downloads/job/KEEP", "downloads/.partial-1/a");
    const { told, asked } = await workerToldOf([rule({ path: join(root, "downloads") })]);
    await until(() => expect(readdirSync(join(root, "downloads")).sort()).toEqual([".partial-1", "job"]));
    // The pass says what it did once it is done, a moment after the folder is gone.
    await until(() => expect(told).toContainEqual(expect.stringContaining("Tidied 1 thing (")));

    // What grows old later goes with a later pass.
    const before = asked();
    put("downloads/older/a.mp4");
    await until(() => expect(existsSync(join(root, "downloads/older"))).toBe(false));
    // The pass that was on its way may take it with it, and the worker asks again after that.
    await until(() => expect(asked()).toBeGreaterThan(before));
    expect(readdirSync(join(root, "downloads")).sort()).toEqual([".partial-1", "job"]);
  });

  // @spec INV-WF-191
  it("says once what it cannot tidy as it was told, however often it is told", async () => {
    const { root } = folderWith(3, "downloads/old/a.mp4");
    const { told, asked } = await workerToldOf([rule({ path: "~/" }), rule({ path: join(root, "downloads"), how: "archive" })]);
    await until(() => expect(asked()).toBeGreaterThan(5));
    expect(told.filter((line) => line.includes("is not tidied"))).toEqual([expect.stringContaining('[[tidy_folders]] "~/" is not tidied')]);
    expect(told.filter((line) => line.includes("This machine has no bucket"))).toHaveLength(1);
    expect(existsSync(join(root, "downloads/old/a.mp4"))).toBe(true);
  });

  it("tidies nothing for a control plane from before it could name such folders", async () => {
    const { root } = folderWith(3, "downloads/old/a.mp4");
    const { asked } = await workerToldOf(undefined);
    await until(() => expect(asked()).toBeGreaterThan(3));
    expect(existsSync(join(root, "downloads/old/a.mp4"))).toBe(true);
  });

  // @spec INV-WF-190
  it("does not begin a second pass while one is still sending a folder to the bucket, and goes on asking about its run folders", async () => {
    const r2 = await openFakeR2();
    vi.stubGlobal("fetch", r2.fetch);
    let release = () => {};
    r2.behaviour.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { root } = folderWith(40, "renders/october/film.mp4");
    const { asked } = await workerToldOf([rule({ path: join(root, "renders"), olderThanHours: 720, how: "archive", as: "renders" })], { runtime: { r2: fakeR2Config } });
    await until(() => expect(r2.requests).toHaveLength(1));
    const before = asked();
    await until(() => expect(asked()).toBeGreaterThan(before + 5));
    // The bucket has heard of the film once: no pass began beside the one that waits for its answer.
    expect(r2.requests).toEqual(["HEAD folders/renders/october/film.mp4"]);
    expect(existsSync(join(root, "renders/october/film.mp4"))).toBe(true);

    r2.behaviour.hold = undefined;
    release();
    await until(() => expect(existsSync(join(root, "renders/october"))).toBe(false));
    expect(r2.objects.get("folders/renders/october/film.mp4")?.toString()).toBe("renders/october/film.mp4");
    expect(r2.uploads()).toEqual(["folders/renders/october/film.mp4", "folders/renders/october.manifest.json"]);
  });
});
