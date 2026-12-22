/** For tests: a provider that makes small real files, notes kept in memory, and the tests every provider must pass. */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Option, Schema } from "effect";
import { afterAll, describe, expect, it } from "vitest";
import type { SendRequest } from "./http";
import { type AnyMediaModel, defineModel, noOptions } from "./model";
import { type JobNotes, makeMedia, type MediaSite } from "./node";
import { type JobProgress, type MediaJob, type MediaOutput, type MediaProvider, MediaProviderError } from "./provider";
import type { MediaKind, MediaRequest } from "./request";
import { TINY_MP4_BASE64 } from "./tiny-video";

const TINY_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/** A tenth of a second of silence. */
const tinyWav = (): Uint8Array => {
  const samples = 800;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + samples * 2, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16_000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(samples * 2, 40);
  return wav;
};

/** The smallest real file of a kind. */
export const tinyFile = (kind: MediaKind): Pick<MediaOutput, "content" | "mimeType"> => {
  switch (kind) {
    case "image":
      return { content: { bytes: Buffer.from(TINY_PNG_BASE64, "base64") }, mimeType: "image/png" };
    case "video":
      return { content: { bytes: Buffer.from(TINY_MP4_BASE64, "base64") }, mimeType: "video/mp4" };
    case "audio":
      return { content: { bytes: tinyWav() }, mimeType: "audio/wav" };
  }
};

const FAKE = "fake";
const family = (): ReadonlyArray<AnyMediaModel> => fakeModels;

/** Takes one of everything, as the larger video models do. 1,000 millicents a second. */
export const fakeVideo = defineModel({
  provider: FAKE,
  id: "video/large",
  kind: "video",
  prompt: { required: true, maxChars: 500 },
  references: [
    { kind: "image", role: "first-frame", max: 1 },
    { kind: "image", role: "last-frame", max: 1 },
    { kind: "image", role: "subject", max: 3 },
    { kind: "image", role: "style", max: 1, strength: true },
    { kind: "video", role: "motion", max: 1 },
    { kind: "audio", role: "lip-sync", max: 1 },
  ],
  maxReferences: 4,
  continues: { maxIds: 1 },
  duration: { seconds: [4, 8], required: true },
  aspectRatios: ["16:9", "9:16"],
  seed: { max: 100 },
  options: Schema.Struct({ camera: Schema.optionalKey(Schema.Literals(["still", "orbit"])) }),
  estimateMillicents: ({ durationSec = 0 }) => durationSec * 1000,
  family,
});
/** Makes the lips of a picture follow speech, and takes nothing else. */
export const fakeTalkingHead = defineModel({
  provider: FAKE,
  id: "video/talking-head",
  kind: "video",
  references: [
    { kind: "image", role: "first-frame", min: 1, max: 1 },
    { kind: "audio", role: "lip-sync", min: 1, max: 1 },
  ],
  options: noOptions,
  estimateMillicents: () => 2000,
  family,
});
export const fakeImage = defineModel({
  provider: FAKE,
  id: "image",
  kind: "image",
  prompt: { required: true },
  aspectRatios: ["1:1"],
  options: noOptions,
  estimateMillicents: () => 300,
  family,
});
const fakeModels: ReadonlyArray<AnyMediaModel> = [fakeVideo, fakeTalkingHead, fakeImage];

/** How a provider behaves in a test. `lost`: it did the work, but its answer never arrived. */
export type Behaviour = "works" | "busy" | "refuses" | "lost";

export interface FakeMediaOptions {
  readonly answers?: MediaProvider["answers"];
  readonly behaviour?: () => Behaviour;
  /** What the job says each time it is asked about, by its request id; done at once by default. */
  readonly progress?: (requestId: string) => JobProgress;
  /** What a file turns out to cost, when the provider says. */
  readonly costMillicents?: number;
}

const troubles: Readonly<Record<Exclude<Behaviour, "works">, MediaProviderError>> = {
  busy: new MediaProviderError({ signature: `provider_rate_limit_${FAKE}`, message: "Too many jobs", retryable: true, charged: "no" }),
  refuses: new MediaProviderError({ signature: `${FAKE}_http_401`, message: "Not allowed", retryable: false, charged: "no" }),
  lost: new MediaProviderError({ signature: `${FAKE}_unreachable`, message: "No answer", retryable: true, charged: "maybe" }),
};

/** A provider that makes small real files. `paid` holds every job it was asked to do for money. */
export const fakeMedia = (options: FakeMediaOptions = {}): MediaProvider & { readonly paid: ReadonlyArray<MediaJob>; readonly asked: ReadonlyArray<string> } => {
  const { answers = "later", behaviour = () => "works", progress = () => ({ state: "done" }), costMillicents } = options;
  const paid: Array<MediaJob> = [];
  const asked: Array<string> = [];
  const work = (job: MediaJob) =>
    Effect.suspend(() => {
      const now = behaviour();
      if (now === "works" || now === "lost") paid.push(job);
      return now === "works" ? Effect.succeed({ requestId: `fake-${paid.length}` }) : Effect.fail(troubles[now]);
    });
  const output = (kind: MediaKind, requestId: string): MediaOutput => ({
    ...tinyFile(kind),
    requestId,
    ...(costMillicents === undefined ? {} : { costMillicents }),
  });
  const shared = { id: FAKE, models: fakeModels, paid, asked };
  return answers === "at-once"
    ? { ...shared, answers, generate: (job) => Effect.map(work(job), ({ requestId }) => output(job.request.kind, requestId)) }
    : {
        ...shared,
        answers,
        submit: work,
        poll: ({ requestId }) =>
          Effect.sync(() => {
            asked.push(requestId);
            return progress(requestId);
          }),
        collect: ({ requestId, request }) => Effect.succeed(output(request.kind, requestId)),
      };
};

export interface MemoryNote {
  readonly value: Schema.Json;
  readonly cost?: { readonly millicents: number; readonly providerId?: string | undefined };
}

/** Notes that outlive a try, as the journal's do. */
export const memoryNotes = (): JobNotes<never> & { readonly kept: Map<string, MemoryNote>; readonly spent: () => number } => {
  const kept = new Map<string, MemoryNote>();
  return {
    kept,
    spent: () => [...kept.values()].reduce((sum, { cost }) => sum + (cost?.millicents ?? 0), 0),
    read: (key) => Effect.sync(() => Option.map(Option.fromUndefinedOr(kept.get(key)), ({ value }) => value)),
    once: (key, work) =>
      Effect.suspend(() => {
        const before = kept.get(key);
        return before ? Effect.succeed(before.value) : Effect.map(work, (note) => (kept.set(key, structuredClone(note)), note.value));
      }).pipe(Effect.uninterruptible),
  };
};

/** A step on this machine that may spend anything. */
export const testSite = (site: Pick<MediaSite<never>, "providers" | "folder"> & Partial<MediaSite<never>>): MediaSite<never> => ({
  step: "run-1/clip",
  notes: memoryNotes(),
  hold: () => Effect.void,
  release: () => Effect.void,
  ...site,
});

/** An HTTP API that behaves in one of the ways a provider must cope with. */
export const apiThat = (behaviour: Behaviour, secret: string, works: SendRequest): SendRequest => {
  switch (behaviour) {
    case "works":
      return works;
    case "busy":
      return () => Promise.resolve(new Response(`{"detail":"slow down, ${secret}"}`, { status: 429 }));
    case "refuses":
      return () => Promise.resolve(new Response(`{"detail":"bad key ${secret}"}`, { status: 401 }));
    case "lost":
      return () => Promise.reject(new Error(`socket hang up while sending ${secret}`));
  }
};

/** What every provider must do. `requests` has one that works for each of its models. */
export const mediaProviderContract = (
  name: string,
  { provider, secret, requests }: {
    readonly provider: (behaviour: Behaviour) => MediaProvider;
    /** The key the provider was given. */
    readonly secret: string;
    readonly requests: ReadonlyArray<MediaRequest>;
  },
): void => {
  const folder = mkdtempSync(join(tmpdir(), "media-contract-"));
  afterAll(() => rmSync(folder, { recursive: true, force: true }));
  const { id, models } = provider("works");

  describe(`${name} as a media provider`, () => {
    it("declares models that are named after it, each with a request that works", () => {
      expect(models.map((model) => model.name)).toEqual(models.map((model) => `${id}/${model.id}`));
      expect(new Set(requests.map(({ model }) => model))).toEqual(new Set(models.map((model) => model.name)));
    });

    it.each(requests.map((request) => [request.model, request] as const))("makes a file with %s", async (_, request) => {
      const make = makeMedia(testSite({ providers: [provider("works")], folder, step: `run-1/${request.model}` }));
      const made = await Effect.runPromise(make(request));
      expect(readFileSync(join(folder, made.path)).byteLength).toBeGreaterThan(0);
      expect(made.model).toBe(request.model);
      expect(made.costMillicents).toBeGreaterThan(0);
    });

    it.each(requests.map((request) => [request.model, request] as const))("refuses what %s does not take, before it is sent", async (_, request) => {
      const make = makeMedia(testSite({ providers: [provider("lost")], folder }));
      const refused = await Effect.runPromise(
        Effect.flip(make({ ...request, durationSec: -1, options: { ...settingsOf(request), notASetting: 1 } })),
      );
      expect(refused).toMatchObject({ _tag: "MediaRefused" });
      expect(refused.message).toContain("notASetting");
      expect(refused.message).toContain("duration");
    });

    const [first] = requests;
    it.each([
      ["busy", { signature: `provider_rate_limit_${id}`, retryable: true, charged: "no" }],
      ["refuses", { retryable: false, charged: "no" }],
      ["lost", { retryable: true, charged: "maybe" }],
    ] as const)("tells a provider that is or was %s apart, without its key", async (behaviour, expected) => {
      if (first === undefined) return expect.unreachable("There is no request to try");
      const failed = await Effect.runPromise(Effect.flip(makeMedia(testSite({ providers: [provider(behaviour)], folder }))(first)));
      expect(failed).toMatchObject({ _tag: "MediaProviderError", ...expected });
      expect(JSON.stringify(failed) + failed.message + (failed.stack ?? "")).not.toContain(secret);
    });
  });
};

const isJsonObject = Schema.is(Schema.JsonObject);
const settingsOf = ({ options }: MediaRequest): Schema.JsonObject => (isJsonObject(options) ? options : {});
