import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { run, serve, tempDir } from "@factorify/testing/testing";
import { makeMedia, type MediaSite } from "./node";
import { type JobProgress, type MediaOutput, type MediaProvider, MediaProviderError } from "./provider";
import type { MediaRequest, ReferenceFile } from "./request";
import { type Behaviour, fakeMedia, fakeVideo, mediaProviderContract, memoryNotes, testSite, tinyFile } from "./testing";

const clip: MediaRequest = { kind: "video", model: fakeVideo.name, prompt: "A tide pool", references: [], continueFrom: [], durationSec: 4 };
const picture: MediaRequest = { kind: "image", model: "fake/image", prompt: "A crab", references: [], continueFrom: [] };
const head: MediaRequest = {
  kind: "video",
  model: "fake/video/talking-head",
  continueFrom: [],
  references: [
    { kind: "image", role: "first-frame", uri: "https://example.com/a.png" },
    { kind: "audio", role: "lip-sync", uri: "https://example.com/a.wav" },
  ],
};

for (const answers of ["later", "at-once"] as const) {
  mediaProviderContract(`The fake that answers ${answers}`, {
    provider: (behaviour) => fakeMedia({ answers, behaviour: () => behaviour }),
    secret: "none",
    requests: [clip, picture, head],
  });
}

/** One step that can be tried again: its notes and folder stay. */
const stepWith = (provider: MediaProvider, more: Partial<MediaSite<never>> = {}) => {
  const notes = memoryNotes();
  const site = testSite({ providers: [provider], folder: tempDir(), notes, ...more });
  return { notes, site, folder: site.folder, attempt: (changes: Partial<MediaSite<never>> = {}) => makeMedia({ ...site, ...changes }) };
};

describe("a job at a provider that answers later", () => {
  it.live("is submitted once, waited for, and charged what it cost in the end", () => Effect.gen(function* () {
    const states: Array<JobProgress> = [{ state: "running", lookAgainMs: 1 }, { state: "running", lookAgainMs: 1 }, { state: "done" }];
    const provider = fakeMedia({ costMillicents: 3500, progress: () => states.shift() ?? { state: "done" } });
    const { attempt, notes, folder } = stepWith(provider);
    const made = yield* attempt()(clip);
    expect(made).toMatchObject({ model: "fake/video/large", requestId: "fake-1", costMillicents: 3500 });
    expect(Buffer.from(readFileSync(join(folder, made.path))).subarray(4, 8).toString()).toBe("ftyp");
    expect(provider.asked).toEqual(["fake-1", "fake-1", "fake-1"]);
    expect([...notes.kept.values()].map(({ cost }) => cost?.millicents)).toEqual([4000, -500]);
    expect(notes.spent()).toBe(3500);
  }));

  it.effect("is collected, not paid for again, by a try after a crash", () => Effect.gen(function* () {
    const provider = fakeMedia({ costMillicents: 3500, progress: () => ({ state: "running", lookAgainMs: 60_000 }) });
    const { attempt, notes } = stepWith(provider);
    const crashed = yield* Effect.forkChild(attempt()(clip), { startImmediately: true });
    yield* Effect.promise(() => expect.poll(() => provider.asked.length).toBe(1));
    yield* Fiber.interrupt(crashed);

    const later = { ...provider, poll: () => Effect.succeed<JobProgress>({ state: "done" }) } as const;
    const made = yield* attempt({ providers: [later], folder: tempDir() })(clip);
    expect(made.requestId).toBe("fake-1");
    // A third try, after the file was made but not published.
    yield* attempt({ providers: [later] })(clip);
    expect(provider.paid).toHaveLength(1);
    expect(notes.spent()).toBe(3500);
  }));

  it.live("goes on waiting for the same job after a timeout", () => Effect.gen(function* () {
    const provider = fakeMedia({ progress: () => ({ state: "running" }) });
    const { attempt } = stepWith(provider);
    const waiting = () => Effect.flip(attempt()(clip, { timeoutSec: 0.05 }));
    expect(yield* waiting()).toMatchObject({ signature: "media_timeout", retryable: true });
    yield* waiting();
    expect(provider.paid).toHaveLength(1);
  }));

  it.effect("is given up when the provider says it failed, and a new try starts another", () => Effect.gen(function* () {
    let failing = true;
    const provider = fakeMedia({
      progress: () => (failing ? { state: "failed", message: "The model fell over", retryable: true, costMillicents: 0 } : { state: "done" }),
    });
    const { attempt, notes } = stepWith(provider);
    expect(yield* Effect.flip(attempt()(clip))).toMatchObject({ signature: "fake_job_failed", message: "The model fell over", retryable: true });
    expect(notes.spent()).toBe(0);
    failing = false;
    expect((yield* attempt()(clip)).requestId).toBe("fake-2");
    expect(notes.spent()).toBe(4000);
  }));
});

describe("a job at a provider that answers at once", () => {
  it.effect("is not paid for again while its file is still here", () => Effect.gen(function* () {
    const provider = fakeMedia({ answers: "at-once", costMillicents: 250 });
    const { attempt, notes, folder } = stepWith(provider);
    const first = yield* attempt()(picture);
    expect(yield* attempt()(picture)).toEqual(first);
    expect(provider.paid).toHaveLength(1);
    // Another machine does not have the file.
    writeFileSync(join(folder, first.path), "something else");
    expect((yield* attempt()(picture)).requestId).toBe("fake-2");
    expect(notes.spent()).toBe(500);
  }));

  it.effect.each(["at-once", "later"] as const)("counts for its estimate when the provider's price is no number: %s", (answers) => Effect.gen(function* () {
    const { attempt, notes } = stepWith(fakeMedia({ answers, costMillicents: Number.NaN }));
    expect(yield* attempt()(answers === "later" ? clip : picture)).toMatchObject({ costMillicents: notes.spent() });
    expect(notes.spent()).toBeGreaterThan(0);
  }));

  it.effect("counts as spent when its answer was lost", () => Effect.gen(function* () {
    let behaviour: Behaviour = "lost";
    const { attempt, notes } = stepWith(fakeMedia({ answers: "at-once", behaviour: () => behaviour }));
    expect(yield* Effect.flip(attempt()(picture))).toMatchObject({ retryable: true, charged: "maybe" });
    expect(notes.spent()).toBe(300);
    behaviour = "works";
    yield* attempt()(picture);
    expect(notes.spent()).toBe(600);
  }));
});

describe("a file that cannot be saved", () => {
  /** The fake, but what it hands over is this. */
  const sending = (fake: MediaProvider, output: () => MediaOutput): MediaProvider =>
    fake.answers === "at-once"
      ? { ...fake, generate: (job) => Effect.map(fake.generate(job), output) }
      : { ...fake, collect: (job) => Effect.map(fake.collect(job), output) };

  /** Answers at once, with where the file is. */
  const linking = (url: string, headers?: Readonly<Record<string, string>>) => {
    const fake = fakeMedia({ answers: "at-once" });
    return { provider: sending(fake, () => ({ content: { url, ...(headers ? { headers } : {}) }, mimeType: "image/png", costMillicents: 900 })), paid: fake.paid };
  };

  it.effect("is noticed before anything is paid", () => Effect.gen(function* () {
    const provider = fakeMedia({ answers: "at-once" });
    const { attempt, folder, notes } = stepWith(provider);
    writeFileSync(join(folder, "media"), "in the way");
    expect(yield* Effect.flip(attempt()(picture))).toMatchObject({ signature: "media_file_failed", charged: "no" });
    expect(provider.paid).toEqual([]);
    expect(notes.spent()).toBe(0);
  }));

  it.live("is fetched again after a passing trouble, not paid for again", () => Effect.gen(function* () {
    let asked = 0;
    const url = yield* Effect.promise(() => serve((_, res) => res.writeHead((asked += 1) === 1 ? 503 : 200).end("the picture")));
    const { provider, paid } = linking(url);
    const { attempt, folder } = stepWith(provider);
    const made = yield* attempt()(picture);
    expect(readFileSync(join(folder, made.path), "utf8")).toBe("the picture");
    expect(paid).toHaveLength(1);
  }));

  it.effect("counts for what the provider says it cost", () => Effect.gen(function* () {
    const { provider } = linking(yield* Effect.promise(() => serve((_, res) => res.writeHead(404).end())));
    const { attempt, notes } = stepWith(provider);
    expect(yield* Effect.flip(attempt()(picture))).toMatchObject({ signature: "media_file_gone", retryable: false, charged: "maybe" });
    expect(notes.spent()).toBe(900);
  }));

  // @spec INV-WF-143
  it.effect.each([
    ["a message", `{"error":"no credit left"}`],
    ["a page", "\n<!doctype html><title>Sign in</title>"],
    ["nothing", ""],
  ] as const)("fails for good when %s was paid for in its place, and counts what it cost", ([, said]) => Effect.gen(function* () {
    const provider = fakeMedia({ answers: "at-once", costMillicents: 250 });
    const { attempt, notes } = stepWith(sending(provider, () => ({ content: { bytes: new TextEncoder().encode(said) }, mimeType: "image/png", costMillicents: 250 })));
    expect(yield* Effect.flip(attempt()(picture))).toMatchObject({ signature: "media_not_a_file", retryable: false, charged: "maybe" });
    expect(notes.spent()).toBe(250);
  }));

  // @spec INV-WF-143
  it.effect("fails for good when a page still stood at the address of a file that was paid for at once", () => Effect.gen(function* () {
    let asked = 0;
    const url = yield* Effect.promise(() => serve((_, res) => {
      asked += 1;
      res.end("<title>Sign in</title>");
    }));
    const { attempt } = stepWith(linking(url).provider);
    const making = yield* Effect.forkChild(Effect.flip(attempt()(picture)));
    while (making.pollUnsafe() === undefined) yield* Effect.andThen(TestClock.withLive(Effect.sleep(5)), TestClock.adjust("20 seconds"));
    const lost = yield* Fiber.join(making);
    expect(lost).toMatchObject({ signature: "media_not_a_file", retryable: false, charged: "maybe" });
    expect(asked).toBe(5);
  }));

  // @spec INV-WF-143
  it.live("is fetched again when a page came in its place, not paid for again", () => Effect.gen(function* () {
    let asked = 0;
    const url = yield* Effect.promise(() => serve((_, res) => res.end((asked += 1) === 1 ? "<html>Try again in a moment</html>" : "the video")));
    const provider = fakeMedia();
    const { attempt, folder } = stepWith(sending(provider, () => ({ content: { url }, mimeType: "video/mp4" })));
    expect(readFileSync(join(folder, (yield* attempt()(clip)).path), "utf8")).toBe("the video");
    expect(provider.paid).toHaveLength(1);
  }));

  // @spec INV-WF-143
  it.effect("is fetched from a new address when the one it had has run out", () => Effect.gen(function* () {
    let addresses = 0;
    const base = yield* Effect.promise(() => serve((req, res) => res.writeHead(req.url === "/1" ? 403 : 200).end("the video")));
    const provider = fakeMedia();
    const { attempt, folder } = stepWith(sending(provider, () => ({ content: { url: `${base}/${(addresses += 1)}` }, mimeType: "video/mp4" })));
    expect(readFileSync(join(folder, (yield* attempt()(clip)).path), "utf8")).toBe("the video");
    expect(provider.paid).toHaveLength(1);
  }));

  it("is followed to where it moved, but the key only as far as its own server", async () => {
    const keys: Array<string | undefined> = [];
    const elsewhere = await serve((req, res) => {
      keys.push(req.headers["x-key"]?.toString());
      res.end("the picture");
    });
    const own = await serve((req, res) => {
      keys.push(req.headers["x-key"]?.toString());
      res.writeHead(302, { location: req.url === "/a" ? "/b" : elsewhere }).end();
    });
    const { attempt, folder } = stepWith(linking(`${own}/a`, { "x-key": "k-123" }).provider);
    const made = await run(attempt()(picture));
    expect(readFileSync(join(folder, made.path), "utf8")).toBe("the picture");
    expect(keys).toEqual(["k-123", "k-123", undefined]);
  });
});

describe("one step that asks more than once", () => {
  it.effect("gets a file for each ask, and the same ones when it is repeated", () => Effect.gen(function* () {
    const provider = fakeMedia();
    const { attempt } = stepWith(provider);
    const all = (make: ReturnType<typeof attempt>) => Effect.all([make(clip), make(clip), make({ ...clip, seed: 5 })], { concurrency: "unbounded" });
    const first = yield* all(attempt());
    expect(new Set(first.map(({ path }) => path)).size).toBe(3);
    expect(yield* all(attempt())).toEqual(first);
    expect(provider.paid).toHaveLength(3);
    expect(new Set(provider.paid.map(({ idempotencyKey }) => idempotencyKey)).size).toBe(3);
  }));

  it.effect("starts a new job when it was sent back, though the request is the same", () => Effect.gen(function* () {
    const provider = fakeMedia();
    const { attempt } = stepWith(provider);
    yield* attempt()(clip);
    yield* attempt({ because: ["Slower, please"] })(clip);
    yield* attempt({ because: ["Slower, please"] })(clip);
    expect(provider.paid).toHaveLength(2);
  }));
});

describe("before anything is spent", () => {
  it.effect("asks whether the run may, and lets go of the money when the call was not made", () => Effect.gen(function* () {
    const held: Array<string> = [];
    const provider = fakeMedia({ behaviour: () => "busy" });
    const { attempt } = stepWith(provider, {
      hold: ({ providerId, estimatedMillicents }) => Effect.sync(() => void held.push(`${providerId} ${estimatedMillicents}`)),
      release: () => Effect.sync(() => void held.push("released")),
    });
    yield* Effect.flip(attempt()(clip));
    expect(held).toEqual(["fake 4000", "released"]);
  }));

  it.effect("keeps the money aside when the job was paid for but could not be noted", () => Effect.gen(function* () {
    const released: Array<string> = [];
    const down = new MediaProviderError({ signature: "journal_unavailable", message: "No answer", retryable: true, charged: "no" });
    const provider = fakeMedia();
    const folder = tempDir();
    const release = (key: string) => Effect.sync(() => void released.push(key));
    const make = (once: MediaSite<MediaProviderError>["notes"]["once"]) =>
      makeMedia<MediaProviderError>({ ...testSite({ providers: [provider], folder }), release, notes: { read: () => Effect.succeedNone, once } });
    yield* Effect.flip(make((_, work) => Effect.andThen(work, Effect.fail(down)))(clip));
    expect([provider.paid.length, released.length]).toEqual([1, 0]);
    yield* Effect.flip(make(() => Effect.fail(down))(clip));
    expect([provider.paid.length, released.length]).toEqual([1, 1]);
  }));

  it.effect("refuses a model or a provider that is not there", () => Effect.gen(function* () {
    const provider = fakeMedia();
    const { attempt } = stepWith(provider);
    expect(yield* Effect.flip(attempt()({ ...clip, model: "fake/video/huge" }))).toMatchObject({
      _tag: "MediaRefused",
      problems: [{ about: "model", modelsThatDo: ["fake/video/large", "fake/video/talking-head"] }],
    });
    expect(yield* Effect.flip(attempt()({ ...clip, model: "acme/one" }))).toMatchObject({ _tag: "MediaUnavailable", provider: "acme" });
    expect(provider.paid).toEqual([]);
  }));
});

describe("files", () => {
  it.effect("are fetched from where the provider left them; one that is gone is not asked for again", () => Effect.gen(function* () {
    let status = 200;
    let jobs = 0;
    const url = `${yield* Effect.promise(() => serve((_, res) => res.writeHead(status).end("the video")))}/v.mp4?signature=s3cret`;
    const provider: MediaProvider = {
      id: "fake",
      models: fakeMedia().models,
      answers: "later",
      submit: () => Effect.sync(() => ({ requestId: `job-${(jobs += 1)}` })),
      poll: () => Effect.succeed({ state: "done" }),
      collect: () => Effect.succeed({ content: { url }, mimeType: "video/mp4" }),
    };
    const { attempt, folder } = stepWith(provider);
    const made = yield* attempt()(clip);
    expect(readFileSync(join(folder, made.path), "utf8")).toBe("the video");
    status = 403;
    const gone = yield* Effect.flip(attempt()(clip));
    expect(gone).toMatchObject({ signature: "media_file_gone", retryable: false });
    expect(gone.message).not.toContain("s3cret");
    status = 200;
    expect((yield* attempt()(clip)).requestId).toBe("job-2");
  }));

  it.effect("given as references are read from where they are, and must still be what was published", () => Effect.gen(function* () {
    const folder = tempDir();
    writeFileSync(join(folder, "a.txt"), "hello");
    const read: Array<string> = [];
    const fake = fakeMedia({ answers: "at-once" });
    const provider: MediaProvider = {
      id: fake.id,
      models: fake.models,
      answers: "at-once",
      generate: ({ read: readReference, request }) =>
        Effect.gen(function* () {
          for (const reference of request.references) read.push(new TextDecoder().decode(yield* readReference(reference)));
          return tinyFile("video");
        }),
    };
    const uri = pathToFileURL(join(folder, "a.txt")).href;
    const style = (more: Partial<ReferenceFile>): MediaRequest => ({ ...clip, references: [{ kind: "image", role: "style", uri, ...more }] });
    const { attempt } = stepWith(provider, {
      readFile: (other) =>
        other === "store://b"
          ? Effect.succeed(Buffer.from("stored"))
          : Effect.fail(new MediaProviderError({ signature: "reference_unreadable", message: "No such file", retryable: false, charged: "no" })),
    });
    yield* attempt()(style({}));
    yield* attempt()(style({ uri: "data:text/plain,inline" }));
    yield* attempt()(style({ uri: "store://b" }));
    expect(read).toEqual(["hello", "inline", "stored"]);
    expect(yield* Effect.flip(attempt()(style({ sha256: "0".repeat(64) })))).toMatchObject({ signature: "reference_unreadable", charged: "no" });
  }));
});
