/** Making media on a machine: each paid job is started once, remembered in the run's journal, and its file saved. */
import { createHash } from "node:crypto";
import { closeSync, createWriteStream, fsyncSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { Effect, Option, Schedule, Schema, Semaphore } from "effect";
import { callProvider, isPassingStatus } from "./http";
import { type MediaRefused, refusal } from "./model";
import { type MediaJob, type MediaMimeType, type MediaOutput, type MediaProvider, MediaProviderError, type SubmittedJob } from "./provider";
import { type MadeMedia, type MediaRequest, providerOf, type ReferenceFile } from "./request";

/** This machine has no key for the provider. Another one may. */
export class MediaUnavailable extends Schema.TaggedError<MediaUnavailable>()("MediaUnavailable", {
  signature: Schema.tag("media_unavailable"),
  message: Schema.String,
  provider: Schema.String,
}) {}

/** What is kept, once and with its cost, while a step is under way. A step that is repeated finds it again. */
export interface JobNotes<E> {
  readonly read: (key: string) => Effect.Effect<Option.Option<Schema.Json>, E>;
  /** The note, or what the work answers with now. The work is not interrupted, and nothing is kept when it fails. */
  readonly once: <F>(
    key: string,
    work: Effect.Effect<{ readonly value: Schema.Json; readonly cost?: { readonly millicents: number; readonly providerId?: string | undefined } }, F>,
  ) => Effect.Effect<Schema.Json, E | F>;
}

interface Started {
  readonly value: JobNote;
  readonly cost: { readonly millicents: number; readonly providerId: string };
}

/** The step a file is made for. */
export interface MediaSite<E> {
  readonly providers: ReadonlyArray<MediaProvider>;
  /** The run and the step: the same each time the step runs. */
  readonly step: string;
  readonly folder: string;
  /** What asked for new work with the same request, such as a reviewer's note. */
  readonly because?: Schema.Json | undefined;
  readonly notes: JobNotes<E>;
  /** Refuses a call the run may not pay for, or sets its estimate aside until the note `key` is kept. */
  readonly hold: (call: { readonly key: string; readonly providerId: string; readonly estimatedMillicents: number }) => Effect.Effect<void, E>;
  /** The call was not made, or cost nothing. */
  readonly release: (key: string) => Effect.Effect<void>;
  /** Reads a uri that is neither http(s) nor data, and a file that is not where its uri says. */
  readonly readFile?: ((uri: string) => Effect.Effect<Uint8Array, MediaProviderError>) | undefined;
}

export type MediaFailure = MediaRefused | MediaUnavailable | MediaProviderError;

const JobNote = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("made"),
    path: Schema.String,
    sha256: Schema.String,
    requestId: Schema.optionalKey(Schema.String),
    costMillicents: Schema.Number,
  }),
  Schema.Struct({ state: Schema.Literal("submitted"), requestId: Schema.String, estimateMillicents: Schema.Number }),
  /** It may have been paid for, but nothing can be collected. */
  Schema.Struct({ state: Schema.Literal("lost"), signature: Schema.String, message: Schema.String, retryable: Schema.Boolean }),
]);
type JobNote = typeof JobNote.Type;
const decodeNote = Schema.decodeUnknownEffect(JobNote);

const EXTENSION: Readonly<Record<MediaMimeType, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
};

/** What a provider says a job cost; undefined when it says nothing, or no amount. */
const priced = (millicents: number | undefined): number | undefined =>
  millicents !== undefined && Number.isFinite(millicents) && millicents >= 0 ? Math.ceil(millicents) : undefined;

const FILE_GONE = "media_file_gone";
const NOT_A_FILE = "media_not_a_file";
const isGone = ({ signature }: MediaProviderError): boolean => signature === FILE_GONE;

const DOWNLOAD_TIMEOUT_MS = 20 * 60_000;
const FIRST_LOOK_MS = 3000;
const LONGEST_BETWEEN_LOOKS_MS = 30_000;

const sha256 = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");

const localError = (what: string, error: string) =>
  new MediaProviderError({ signature: "media_file_failed", message: `Could not ${what}: ${error}`, retryable: true, charged: "no" });

const onDisk = <A>(what: string, work: () => A): Effect.Effect<A, MediaProviderError> =>
  Effect.try({ try: work, catch: (error) => localError(what, String(error)) });

/** Whether a server that said all was well sent something other than the file: nothing, a message or a page. No picture, video or sound begins like those. */
const isNoFile = (path: string): boolean => {
  const file = openSync(path, "r");
  try {
    const start = Buffer.alloc(100);
    return /^\s*(?:[<{]|$)/.test(start.toString("latin1", 0, readSync(file, start)));
  } finally {
    closeSync(file);
  }
};

const writeThrough = (path: string): void => {
  const file = openSync(path, "r");
  try {
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
};

/** Try again a few times, seconds apart, what may succeed later. */
const patiently = <A>(work: Effect.Effect<A, MediaProviderError>) =>
  Effect.retry(work, { while: ({ retryable }) => retryable, schedule: Schedule.exponential("2 seconds"), times: 4 });

/** `fetch`, but the headers, which may hold a key, go to no other server than the one they were meant for. */
const fetchFile = (url: URL, headers: Readonly<Record<string, string>>, signal: AbortSignal, redirects = 5): Promise<Response> =>
  fetch(url, { headers, signal, redirect: "manual" }).then((response) => {
    const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
    if (location === null || redirects === 0) return response;
    const next = new URL(location, url);
    return (response.body?.cancel() ?? Promise.resolve()).then(() => fetchFile(next, next.origin === url.origin ? headers : {}, signal, redirects - 1));
  });

const download = (url: string, headers: Readonly<Record<string, string>>, path: string): Effect.Effect<void, MediaProviderError> =>
  Effect.tryPromise({
    try: (interrupted) => {
      const signal = AbortSignal.any([interrupted, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]);
      return fetchFile(new URL(url), headers, signal).then((response) => {
        const { ok, status, body } = response;
        if (ok && body) return pipeline(Readable.from(body), createWriteStream(path), { signal }).then(() => undefined);
        return (body?.cancel() ?? Promise.resolve()).then(() => status);
      });
    },
    // The address may carry a signature, so it is not told.
    catch: (error) => localError("download the file", error instanceof Error ? error.name : "failed"),
  }).pipe(
    Effect.flatMap((status) =>
      status === undefined
        ? Effect.void
        : new MediaProviderError({
            signature: isPassingStatus(status) ? "media_file_failed" : FILE_GONE,
            message: `The file could not be downloaded: ${status}`,
            retryable: isPassingStatus(status),
            charged: "no",
          }),
    ),
  );

/** A file that a request refers to cannot be read. */
export const badReference = (message: string, retryable = false) => new MediaProviderError({ signature: "reference_unreadable", message, retryable, charged: "no" });

const readReference =
  (readOther: MediaSite<never>["readFile"]) =>
  (reference: ReferenceFile): Effect.Effect<Uint8Array, MediaProviderError> => {
    const { uri } = reference;
    const name = `the ${reference.role} ${reference.kind}`;
    const scheme = uri.slice(0, Math.max(0, uri.indexOf(":")));
    const other = (why?: string) => readOther?.(uri) ?? Effect.fail(badReference(why ?? `This worker cannot read ${name}: ${uri}`));
    const bytes =
      scheme === "http" || scheme === "https" || scheme === "data"
        ? Effect.map(callProvider({ provider: "reference", url: uri }), (answer) => answer.bytes)
        : scheme === "file"
          ? Effect.catch(
              Effect.try({ try: (): Uint8Array => readFileSync(fileURLToPath(uri)), catch: (error) => `Could not read ${name}: ${String(error)}` }),
              other,
            )
          : other();
    return Effect.filterOrFail(
      bytes,
      (read) => reference.sha256 === undefined || sha256(read) === reference.sha256,
      () => badReference(`${name} is no longer the file that was published: ${uri}`),
    );
  };

/** How one step makes media. Asked twice for the same thing, it makes two; the step repeated gets the same two again. */
export const makeMedia = <E>(site: MediaSite<E>) => {
  const { providers, step, folder, because, notes } = site;
  const choosing = Semaphore.makeUnsafe(1);
  /** Jobs that calls of this attempt have or are making. */
  const taken = new Set<string>();
  /** Within `folder`; made before anything is paid. */
  const ownFolder = `media/${step.replaceAll(/[^\w-]+/g, "-").slice(-60)}-${sha256(step).slice(0, 8)}`;

  const save = (key: string, providerId: string, { content, mimeType }: MediaOutput): Effect.Effect<string, MediaProviderError> =>
    Effect.gen(function* () {
      const path = `${ownFolder}/${key}${EXTENSION[mimeType]}`;
      const target = join(folder, path);
      const part = `${target}.part`;
      if ("bytes" in content) yield* onDisk("save the file", () => writeFileSync(part, content.bytes));
      else yield* download(content.url, content.headers ?? {}, part);
      if (yield* onDisk("read the file", () => isNoFile(part))) {
        return yield* new MediaProviderError({
          signature: NOT_A_FILE,
          message: `${providerId} said that all was well, but sent a message, a web page or nothing in place of the ${mimeType} file. Look at the account there before you pay for it again`,
          retryable: !("bytes" in content),
          charged: "no",
        });
      }
      // The job's note in the journal names this file, and without it a power cut would have the job paid for again.
      yield* onDisk("save the file", () => {
        writeThrough(part);
        renameSync(part, target);
      });
      yield* Effect.ignore(onDisk("save the file", () => writeThrough(dirname(target))));
      return path;
    });

  const hashOf = (path: string) => onDisk("read the file", () => sha256(readFileSync(join(folder, path))));

  const stillHere = ({ path, sha256: hash }: { readonly path: string; readonly sha256: string }): Effect.Effect<boolean> =>
    Effect.match(hashOf(path), { onSuccess: (found) => found === hash, onFailure: () => false });

  const noteOf = (value: Schema.Json) => Effect.orDie(decodeNote(value));

  /** The job of an earlier try that can still be used, or the key for a new one. */
  const choose = (jobs: string): Effect.Effect<{ readonly key: string; readonly note?: JobNote }, E> =>
    choosing.withPermit(
      Effect.gen(function* () {
        for (let n = 1; ; n += 1) {
          const key = `${jobs}-${n}`;
          if (taken.has(key)) continue;
          const kept = yield* notes.read(key);
          const note = Option.isSome(kept) ? yield* noteOf(kept.value) : undefined;
          const usable =
            note === undefined ||
            (note.state === "made" && (yield* stillHere(note))) ||
            (note.state === "submitted" && Option.isNone(yield* notes.read(`${key}-gone`)));
          if (!usable) continue;
          taken.add(key);
          return { key, ...(note ? { note } : {}) };
        }
      }),
    );

  const start = (key: string, provider: MediaProvider, job: MediaJob, estimate: number): Effect.Effect<JobNote, MediaProviderError | E> => {
    const cost = (millicents: number) => ({ millicents, providerId: provider.id });
    const work: Effect.Effect<Started, MediaProviderError> =
      provider.answers === "at-once"
        ? Effect.gen(function* () {
            const output = yield* provider.generate(job);
            const costMillicents = priced(output.costMillicents) ?? estimate;
            const { requestId } = output;
            return yield* patiently(save(key, provider.id, output)).pipe(
              Effect.flatMap((path) => Effect.map(hashOf(path), (hash) => ({ path, sha256: hash }))),
              Effect.match({
                onSuccess: (file): JobNote => ({ state: "made", ...file, ...(requestId === undefined ? {} : { requestId }), costMillicents }),
                // Another try pays for another job.
                onFailure: ({ signature, message, retryable }): JobNote => ({ state: "lost", signature, message, retryable: retryable && signature !== NOT_A_FILE }),
              }),
              Effect.map((value): Started => ({ value, cost: cost(costMillicents) })),
            );
          })
        : Effect.map(provider.submit(job), ({ requestId }) => ({
            value: { state: "submitted", requestId, estimateMillicents: estimate },
            cost: cost(estimate),
          }));
    return Effect.gen(function* () {
      yield* site.hold({ key, providerId: provider.id, estimatedMillicents: estimate });
      let mayBePaid = false;
      const paying = Effect.suspend(() => {
        mayBePaid = true;
        return work;
      });
      const value = yield* notes
        .once(
          key,
          Effect.catchTag(paying, "MediaProviderError", (error) => {
            if (error.charged === "no") {
              mayBePaid = false;
              return Effect.fail(error);
            }
            const { signature, message, retryable } = error;
            return Effect.succeed<Started>({ value: { state: "lost", signature, message, retryable }, cost: cost(estimate) });
          }),
        )
        // Paid for but not noted, because the journal could not be reached: the estimate stays held.
        .pipe(Effect.onError(() => (mayBePaid ? Effect.void : site.release(key))));
      return yield* noteOf(value);
    });
  };

  /** Wait for a job that was submitted, by this try or an earlier one, and fetch its file. */
  const collect = (
    key: string,
    provider: Extract<MediaProvider, { readonly answers: "later" }>,
    job: SubmittedJob,
    estimate: number,
  ): Effect.Effect<Pick<MadeMedia, "path" | "costMillicents">, MediaProviderError | E> =>
    Effect.gen(function* () {
      const settle = (said: number | undefined): Effect.Effect<void, E> => {
        const costMillicents = priced(said) ?? estimate;
        return costMillicents === estimate
          ? Effect.void
          : notes.once(
              `${key}-paid`,
              // The estimate is on the job's own note already.
              Effect.succeed({ value: { costMillicents }, cost: { millicents: costMillicents - estimate, providerId: provider.id } }),
            ).pipe(Effect.asVoid);
      };
      const giveUp = (message: string): Effect.Effect<void, E> => Effect.asVoid(notes.once(`${key}-gone`, Effect.succeed({ value: { message } })));

      for (let looks = 0; ; looks += 1) {
        const progress = yield* patiently(provider.poll(job));
        if (progress.state === "done") break;
        if (progress.state === "failed") {
          const { message, retryable, costMillicents } = progress;
          yield* settle(costMillicents);
          yield* giveUp(message);
          return yield* new MediaProviderError({ signature: `${provider.id}_job_failed`, message, retryable, charged: "no" });
        }
        yield* Effect.sleep(progress.lookAgainMs ?? Math.min(FIRST_LOOK_MS * 1.5 ** looks, LONGEST_BETWEEN_LOOKS_MS));
      }
      const output = yield* patiently(provider.collect(job));
      yield* settle(output.costMillicents);
      const path = yield* patiently(save(key, provider.id, output)).pipe(
        // Its address may have run out meanwhile, and a new one costs nothing.
        Effect.catchIf(isGone, () => patiently(Effect.flatMap(provider.collect(job), (again) => save(key, provider.id, again)))),
        Effect.tapError((error) => (isGone(error) ? giveUp(error.message) : Effect.void)),
      );
      return { path, costMillicents: priced(output.costMillicents) ?? estimate };
    });

  return (request: MediaRequest, { timeoutSec = 3600 }: { readonly timeoutSec?: number | undefined } = {}): Effect.Effect<MadeMedia, MediaFailure | E> =>
    Effect.gen(function* () {
      const provider = providers.find(({ id }) => id === providerOf(request.model));
      if (provider === undefined) {
        const id = providerOf(request.model);
        return yield* new MediaUnavailable({ provider: id, message: `This worker has no provider "${id}" for ${request.model}` });
      }
      const model = provider.models.find(({ name }) => name === request.model);
      if (model === undefined) {
        const modelsThatDo = provider.models.filter(({ kind }) => kind === request.kind).map(({ name }) => name);
        return yield* refusal(request.model, [{ about: "model", message: "there is no such model", modelsThatDo }]);
      }
      const estimate = yield* model.check(request);
      const jobs = `job-${sha256(JSON.stringify([request, because ?? null])).slice(0, 12)}`;
      const { key, note: earlier } = yield* choose(jobs);
      const job: MediaJob = { modelId: model.id, request, idempotencyKey: `${step}/${key}`, read: readReference(site.readFile) };
      return yield* Effect.gen(function* () {
        yield* onDisk("make a folder", () => mkdirSync(join(folder, ownFolder), { recursive: true }));
        const note = earlier ?? (yield* start(key, provider, job, estimate));
        const facts = { model: request.model };
        if (note.state === "lost") return yield* new MediaProviderError({ ...note, charged: "maybe" });
        const { requestId } = note;
        if (note.state === "made") return { ...facts, path: note.path, ...(requestId === undefined ? {} : { requestId }), costMillicents: note.costMillicents };
        if (provider.answers !== "later" || requestId === undefined) {
          return yield* new MediaProviderError({ signature: "media_job_unknown", message: `${provider.id} cannot be asked about a job`, retryable: false, charged: "no" });
        }
        const collected = yield* collect(key, provider, { modelId: model.id, requestId, request }, note.estimateMillicents).pipe(
          Effect.timeoutOrElse({
            duration: `${timeoutSec} seconds`,
            orElse: () =>
              new MediaProviderError({
                signature: "media_timeout",
                message: `${request.model} was not done after ${timeoutSec} s. The next try carries on with the same job`,
                retryable: true,
                charged: "no",
              }),
          }),
        );
        return { ...facts, ...collected, requestId };
      }).pipe(Effect.onError(() => Effect.sync(() => taken.delete(key))));
    });
};
