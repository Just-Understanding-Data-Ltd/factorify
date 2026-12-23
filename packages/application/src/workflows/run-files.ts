/**
 * Files a worker sends for a run it holds, for workers with neither R2 nor the artifacts folder. The
 * file is recorded as the run's artifact at once, so the usual artifact reading serves it. And files a
 * worker asks for by the address an earlier step was given, wherever they are now.
 */
import { createHash, randomUUID } from "node:crypto";
import { type FileHandle, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { Effect, Stream } from "effect";
import { attemptFolder, giveName, holdsRunLease, isSafeRunId, publishedFileAt, publishedR2Key, putR2File, recordStepOutput, writeThrough } from "@domains/factory-runs";
import { inTransaction } from "@factorify/runtime";
import { type Artifact, MEDIA_TYPE } from "@factorify/sdk/protocol";
import { type ArtifactSource, locatePublishedPath, runFolder } from "./artifacts";
import type { ControlPlaneError } from "../platform/schemas";
import { type ControlPlaneDeps, refuse } from "../platform/use-case";

interface RunLease {
  readonly workerId: string;
  readonly runId: string;
  readonly attempt: number;
}

export interface RunFileUpload extends RunLease {
  readonly name: string;
  readonly sha256: string;
  readonly mimeType: string | undefined;
  /** The length the sender announced, to refuse a file that is too large before it is sent. */
  readonly declaredBytes: number | undefined;
  readonly body: AsyncIterable<Uint8Array>;
}

const SAFE_NAME = /^[A-Za-z0-9][\w.-]{0,199}$/;

const leaseLost = ({ workerId, runId, attempt }: RunLease) =>
  refuse("conflict", `Worker ${workerId} does not hold attempt ${attempt} of run ${runId}`);

/** Write the body to an open file as it arrives, and answer what was measured. */
const receive = (
  file: FileHandle,
  body: AsyncIterable<Uint8Array>,
  maxBytes: number,
): Effect.Effect<{ readonly sha256: string; readonly bytes: number }, ControlPlaneError> =>
  Effect.gen(function* () {
    const hash = createHash("sha256");
    let bytes = 0;
    yield* Stream.fromAsyncIterable(body, () => refuse("bad_request", "The upload was cut off")).pipe(
      Stream.runForEach((chunk) => {
        bytes += chunk.byteLength;
        if (bytes > maxBytes) return Effect.fail(refuse("payload_too_large", `The file exceeds ${maxBytes} bytes`));
        hash.update(chunk);
        return Effect.tryPromise({
          try: () => file.appendFile(chunk),
          catch: (err) => refuse("external_error", `Could not write the file: ${String(err)}`),
        });
      }),
    );
    return { sha256: hash.digest("hex"), bytes };
  });

/**
 * Where the published file with this `file://` or `r2://` address is now, for the worker that holds the
 * attempt. Its workflow may have been given the file of any run, such as a child's.
 */
export const locateForWorker = (
  deps: Pick<ControlPlaneDeps, "db" | "runArtifacts" | "artifactsRoot" | "r2Config">,
  { uri, ...lease }: RunLease & { readonly uri: string },
): Effect.Effect<ArtifactSource, ControlPlaneError> =>
  Effect.gen(function* () {
    if (!holdsRunLease(deps.db.orm, { ...lease, at: new Date().toISOString() })) {
      return yield* leaseLost(lease);
    }
    const path = /^(?:file:\/\/|r2:\/\/[^/]+\/)(.+)$/.exec(uri)?.[1];
    if (path === undefined || !publishedFileAt(path)) return yield* refuse("bad_request", "Not the address of a published file");
    return yield* locatePublishedPath(deps, path);
  });

const SHA256 = /^[0-9a-f]{64}$/;

const knownType = (mimeType = ""): string => {
  const declared = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  return MEDIA_TYPE.test(declared) ? declared : "application/octet-stream";
};

/** An artifact's bytes never change once recorded, so its address cannot be given to others. */
const mustBeNew = ({ runArtifacts }: Pick<ControlPlaneDeps, "runArtifacts">, runId: string, { uri, sha256 }: Pick<Artifact, "uri" | "sha256">) =>
  runArtifacts.listForRun(runId).pipe(
    Effect.filterOrFail(
      (recorded) => !recorded.some((artifact) => artifact.uri === uri && artifact.sha256 !== sha256),
      () => refuse("bad_request", `This attempt already has another file named ${uri.slice(uri.lastIndexOf("/") + 1)}`),
    ),
  );

/** Record a file that the worker holding the attempt has put into the artifacts folder or R2 itself. */
export const recordRunFile = (
  deps: Pick<ControlPlaneDeps, "db" | "runArtifacts">,
  { workerId, runId, attempt, uri, sha256, mimeType, bytes }: RunLease & Artifact,
): Effect.Effect<void, ControlPlaneError> =>
  Effect.gen(function* () {
    const file = /^(file|r2):\/\//.test(uri) ? publishedFileAt(uri) : undefined;
    if (file?.runId !== runId || file.folder !== attemptFolder(attempt)) return yield* refuse("bad_request", "Not the address of a file this attempt published");
    if (!SHA256.test(sha256)) return yield* refuse("bad_request", "The file's sha256 is missing or malformed");
    if (!Number.isSafeInteger(bytes) || bytes < 0) return yield* refuse("bad_request", "The file's size must be a whole number of bytes");
    yield* mustBeNew(deps, runId, { uri, sha256 });
    const at = new Date().toISOString();
    const kept = yield* inTransaction(deps.db.orm, (tx) => {
      if (!holdsRunLease(tx, { workerId, runId, attempt, at })) return false;
      recordStepOutput(tx, { runId, uri, sha256, mimeType: knownType(mimeType), bytes }, at);
      return true;
    });
    if (!kept) return yield* leaseLost({ workerId, runId, attempt });
  });

/** Store a file for the attempt the worker holds. Sending the same file again answers the same artifact. */
export const receiveRunFile = (
  deps: Pick<ControlPlaneDeps, "db" | "configStore" | "artifactsRoot" | "r2Config" | "runArtifacts">,
  upload: RunFileUpload,
): Effect.Effect<Artifact, ControlPlaneError> =>
  Effect.gen(function* () {
    const { runId, workerId, attempt, name, body } = upload;
    if (!isSafeRunId(runId)) return yield* refuse("bad_request", "Unsafe run id");
    if (!SAFE_NAME.test(name) || name.includes("..")) {
      return yield* refuse("bad_request", "Unsafe file name: use letters, digits, dot, dash and underscore");
    }
    if (!Number.isSafeInteger(attempt) || attempt < 1) return yield* refuse("bad_request", "attempt must be a whole number from 1");
    const sha256 = upload.sha256.toLowerCase();
    if (!SHA256.test(sha256)) return yield* refuse("bad_request", "The file's sha256 is missing or malformed");
    const mimeType = knownType(upload.mimeType);

    const holdsLease = () => holdsRunLease(deps.db.orm, { runId, workerId, attempt, at: new Date().toISOString() });
    // Before anything is received, so a caller without the lease cannot fill the disk.
    if (!holdsLease()) return yield* leaseLost(upload);
    const maxBytes = deps.configStore.getConfig().storage.workerUploadMaxMb * 1024 * 1024;
    if ((upload.declaredBytes ?? 0) > maxBytes) return yield* refuse("payload_too_large", `The file exceeds ${maxBytes} bytes`);

    const folder = yield* runFolder(deps.artifactsRoot, runId, attemptFolder(attempt));
    const partial = join(folder, `.${randomUUID()}.part`);
    const { r2Config } = deps;
    const key = publishedR2Key({ runId, folder: attemptFolder(attempt), name });
    const target = join(folder, name);
    const uri = r2Config ? `r2://${r2Config.bucket}/${key}` : `file://${target}`;

    return yield* Effect.acquireUseRelease(
      Effect.tryPromise({
        try: () => open(partial, "wx"),
        catch: (err) => refuse("external_error", `Could not write the file: ${String(err)}`),
      }),
      (file) =>
        Effect.gen(function* () {
          const received = yield* receive(file, body, maxBytes);
          if (received.sha256 !== sha256) return yield* refuse("bad_request", "The file does not match its sha256");
          const stored: Artifact = { uri, sha256, mimeType, bytes: received.bytes };
          yield* mustBeNew(deps, runId, stored);
          if (r2Config) {
            yield* putR2File({ cfg: r2Config, key, path: partial, sha256, bytes: received.bytes, contentType: mimeType }).pipe(
              Effect.mapError(({ message }) => refuse("external_error", message)),
            );
          } else {
            yield* writeThrough(partial).pipe(Effect.mapError((why) => refuse("external_error", `Could not write the file: ${why}`)));
          }
          // The lease may have moved on while the file was on its way.
          const kept = yield* inTransaction(deps.db.orm, (tx) => {
            if (!holdsLease()) return false;
            if (!r2Config) giveName(partial, target);
            recordStepOutput(tx, { runId, ...stored }, new Date().toISOString());
            return true;
          });
          return kept ? stored : yield* leaseLost(upload);
        }),
      (file) =>
        Effect.promise(() => file.close().then(() => rm(partial, { force: true }))).pipe(
          Effect.catchCause((cause) => Effect.logWarning(`Could not remove ${partial}`, cause)),
        ),
    );
  });
