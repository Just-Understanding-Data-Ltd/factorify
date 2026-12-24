/** Typed workflows that make media on this worker: the real engine and step host, and a provider that costs nothing. */
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type ClaimSpendLimits, runFolderPath } from "@factorify/application/control-plane/worker";
import type { MediaProvider } from "@factorify/media-core";
import { fakeImage, fakeMedia, fakeVideo, tinyFile } from "@factorify/media-core/testing";
import { buildSanitizedOAuthEnv } from "@factorify/provider-core/node";
import { type AnyWorkflow, generate, generateMedia, humanReview, step, workflow } from "@factorify/sdk";
import { runWorkflow } from "@factorify/sdk/engine";
import { memoryRun } from "@factorify/sdk/testing";
import { tempDir } from "@factorify/testing/testing";
import { Effect, Schema } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_AGENT_WORKSPACE_ROOT } from "./agent-bridge";
import { makeControlPlaneClient } from "./client";
import type { WorkerRuntimeConfig } from "./runtime-config";
import { makeQueueKeeper } from "./queue-keeper";
import { mediaCapabilities, mediaFromEnv } from "./media";
import { makeSpendLedger } from "./spend-ledger";
import { makeStepHost } from "./step-host";
import { claimedRun, fakeControlPlane } from "./testing";

const dirs: Array<string> = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

let runs = 0;
const machine = (options: { readonly media: ReadonlyArray<MediaProvider>; readonly spendLimits?: ClaimSpendLimits; readonly runtime?: Partial<WorkerRuntimeConfig>; readonly url?: string }) => {
  const dir = tempDir();
  const runId = `run_media_${process.pid}_${(runs += 1)}`;
  const baseUrl = options.url ?? "http://127.0.0.1:1";
  dirs.push(runFolderPath(DEFAULT_AGENT_WORKSPACE_ROOT, { controlPlaneUrl: baseUrl, runId }) ?? dir);
  const ledger = makeSpendLedger();
  const { media } = options;
  const host = makeStepHost({
    run: { ...claimedRun(runId), attempts: 1 },
    // This control plane only takes note of files: they have no labels, and nothing else is missing.
    client: { ...makeControlPlaneClient({ baseUrl, bearerToken: "", workerId: "w1" }), recordFile: () => Effect.void },
    runtime: { artifactsRoot: join(dir, "artifacts"), media, ...options.runtime },
    queues: makeQueueKeeper([], { unlimited: mediaCapabilities(media) }),
    signal: new AbortController().signal,
    spendLimits: options.spendLimits,
    ledger,
    onPlaced: () => undefined,
    retryBaseMs: 1,
  });
  return {
    ledger,
    /** One attempt, with the ledger told of what is saved as workflow-run.ts does. */
    attempt: (flow: AnyWorkflow, memory: Pick<ReturnType<typeof memoryRun>, "claim">) => {
      const journal = memory.claim();
      return Effect.runPromise(
        runWorkflow(flow, {
          journal: { ...journal, finishStep: (each) => Effect.tap(journal.finishStep(each), () => Effect.sync(() => ledger.settle(each.name, each.costMillicents))) },
          host,
        }),
      );
    },
  };
};

const options = { version: 1, input: Schema.Null };
const clip = (name: string, prompt: string) => generate(name, { kind: "video", model: fakeVideo, prompt, durationSec: 4 });
const Uri = Schema.Struct({ uri: Schema.String });

describe("generate on a worker", () => {
  it("publishes the file, and the run is charged what the provider said", async () => {
    const flow = workflow("film", options, () => clip("clip", "Low tide"));
    const memory = memoryRun({ workflow: flow, input: null });
    const { attempt, ledger } = machine({ media: [fakeMedia({ costMillicents: 3500 })] });
    expect(await attempt(flow, memory)).toMatchObject({ status: "completed" });
    const outcome = memory.outcome();
    expect(outcome).toMatchObject({ ok: true, value: { mimeType: "video/mp4", model: "fake/video/large", requestId: "fake-1", costMillicents: 3500 } });
    const { uri } = Schema.decodeUnknownSync(Uri)(outcome?.ok ? outcome.value : null);
    const { content } = tinyFile("video");
    expect(readFileSync(fileURLToPath(uri))).toEqual("bytes" in content ? content.bytes : undefined);
    expect(ledger.total()).toBe(3500);
    expect(ledger.owed()).toEqual([]);
  });

  it("tells the control plane the size of what it made", async () => {
    const cp = await fakeControlPlane();
    const flow = workflow("film", options, () => generate("still", { kind: "image", model: fakeImage, prompt: "A crab" }));
    await machine({ media: [fakeMedia()], url: cp.url }).attempt(flow, memoryRun({ workflow: flow, input: null }));
    expect(cp.sent("enrichments")).toMatchObject([{ enricherId: "core-media-probe", tags: ["image", "1:1"] }]);
  });

  it("does not let calls made at once pass the run's limit together", async () => {
    const flow = workflow("film", options, () =>
      Effect.all([Effect.exit(clip("one", "Low tide")), Effect.exit(clip("two", "High tide"))], { concurrency: "unbounded" }).pipe(Effect.as("done")),
    );
    const memory = memoryRun({ workflow: flow, input: null });
    const provider = fakeMedia();
    const { attempt, ledger } = machine({ media: [provider], spendLimits: { perRunMaxMillicents: 6000, allowedBilledProviders: [], runSpentMillicents: 0 } });
    await attempt(flow, memory);
    expect(provider.paid).toHaveLength(1);
    const refused = memory.entries().find(({ name }) => name === "two")?.outcome;
    expect(refused?.ok === false && refused.error.signature).toContain("spend");
    expect(ledger.total()).toBe(4000);
  });

  it.each([
    ["the provider had no room for it", { behaviour: () => "busy" }],
    ["it turned out to be free", { answers: "at-once", costMillicents: 0 }],
  ] as const)("lets go of what was held for a job when %s", async (_, provider) => {
    const flow = workflow("film", options, () => clip("clip", "Low tide"));
    const { attempt, ledger } = machine({ media: [fakeMedia(provider)] });
    await attempt(flow, memoryRun({ workflow: flow, input: null }));
    expect(ledger.owed()).toEqual([]);
    expect(ledger.total()).toBe(0);
  });

  // @spec INV-DISPATCH-031
  it("puts the run down before a job that would pass what is left of the day", async () => {
    const flow = workflow("film", options, () => clip("clip", "Low tide"));
    const provider = fakeMedia();
    const { attempt } = machine({ media: [provider] });
    const memory = memoryRun({ workflow: flow, input: null });
    const day = (millicents: number) => ({
      claim: () => {
        const journal = memory.claim();
        return { ...journal, startStep: (each: Parameters<typeof journal.startStep>[0]) => Effect.map(journal.startStep(each), (reply) => (reply.next === "run" ? { ...reply, spendLimit: { cap: "daily" as const, millicents } } : reply)) };
      },
    });
    expect(await attempt(flow, day(3_999))).toMatchObject({ end: "released", reason: "retry" });
    expect(provider.paid).toHaveLength(0);
    expect(await attempt(flow, day(4_000))).toMatchObject({ status: "completed" });
  });

  it("hands the run to a worker that has the provider", async () => {
    const flow = workflow("film", options, () => clip("clip", "Low tide"));
    const memory = memoryRun({ workflow: flow, input: null });
    expect(await machine({ media: [] }).attempt(flow, memory)).toMatchObject({ end: "released", reason: "elsewhere" });
    expect(await machine({ media: [fakeMedia()] }).attempt(flow, memory)).toMatchObject({ status: "completed" });
  });

  it("reads a reference that an earlier step published to R2", async () => {
    const asked: Array<string> = [];
    vi.stubGlobal("fetch", (url: string) => {
      asked.push(url);
      return Promise.resolve(new Response("a picture"));
    });
    const read: Array<string> = [];
    const { models } = fakeMedia();
    const reader: MediaProvider = {
      id: "fake",
      models,
      answers: "at-once",
      generate: ({ request, read: readReference }) =>
        Effect.gen(function* () {
          for (const each of request.references) read.push(new TextDecoder().decode(yield* readReference(each)));
          return tinyFile("video");
        }),
    };
    const picture = { kind: "image", role: "first-frame", uri: "r2://films/runs/1/a.png" } as const;
    const flow = workflow("film", options, () => generate("clip", { kind: "video", model: fakeVideo, prompt: "Tide", durationSec: 4, references: [picture] }));
    const r2 = { accountId: "acc", bucket: "films", accessKeyId: "id", secretAccessKey: "s" };
    const memory = memoryRun({ workflow: flow, input: null });
    await machine({ media: [reader], runtime: { r2 } }).attempt(flow, memory);
    expect(asked[0]).toBe("https://acc.r2.cloudflarestorage.com/films/runs/1/a.png");
    expect(read).toEqual(["a picture"]);
  });

  it("is asked again each time the run is sent back, also with nothing but other scores", async () => {
    const film = step("film", {}, Effect.as(generateMedia({ kind: "video", model: fakeVideo, prompt: "Tide", durationSec: 4 }), "done"));
    const flow = workflow("film", options, () => film.pipe(Effect.andThen(humanReview("cut")), Effect.as("done")));
    const memory = memoryRun({ workflow: flow, input: null });
    const provider = fakeMedia();
    const { attempt } = machine({ media: [provider] });
    await attempt(flow, memory);
    for (const likeness of [2, 3]) {
      memory.rewind("film", "", { data: { likeness } });
      await attempt(flow, memory);
    }
    expect(provider.paid).toHaveLength(3);
  });

  it("can make two files in one step", async () => {
    const image = generateMedia({ kind: "image", model: fakeImage, prompt: "A crab" });
    const flow = workflow("film", options, () => step("pictures", { success: Schema.Array(Schema.String) }, Effect.map(Effect.all([image, image]), (files) => files.map(({ uri }) => uri))));
    const memory = memoryRun({ workflow: flow, input: null });
    const provider = fakeMedia({ answers: "at-once" });
    await machine({ media: [provider] }).attempt(flow, memory);
    expect(provider.paid).toHaveLength(2);
    expect(memory.outcome()).toMatchObject({ ok: true });
  });
});

it("offers the providers whose key is in the environment", () => {
  expect(mediaCapabilities(mediaFromEnv({ ELEVENLABS_API_KEY: "sk-secret" }))).toEqual(["media:elevenlabs"]);
  expect(mediaFromEnv({ ELEVENLABS_API_KEY: " " })).toEqual([]);
  expect(mediaFromEnv({})).toEqual([]);
});

it("keeps the keys of media providers from agents and commands", () => {
  expect(buildSanitizedOAuthEnv({ ELEVENLABS_API_KEY: "sk-secret", PATH: "/bin" })).not.toHaveProperty("ELEVENLABS_API_KEY");
});
