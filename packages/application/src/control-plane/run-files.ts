/**
 * Files a worker sends for a run it holds, for workers with neither R2 nor the artifacts folder. The
 * file is recorded as the run's artifact at once, so the usual artifact reading serves it. And files a
 * worker asks for by the address an earlier step was given, wherever they are now.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, renameSync } from "node:fs";
import { type FileHandle, open, rm } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { Effect, Stream } from "effect";
import { holdsRunLease, isSafeRunId, publishedFileAt, recordStepOutput } from "@tx-agent-kit/factory-runs";
import { putR2File } from "./adapters";
import { type ArtifactSource, locatePublishedPath } from "./artifacts";
import { ControlPlaneError } from "./schemas";
import { type ControlPlaneDeps, fromDomainError } from "./use-case";

export interface RunFileUpload {
  readonly workerId: string;
  readonly runId: string;
  readonly attempt: number;
  readonly name: string;
  readonly sha256: string;
  readonly mimeType: string | undefined;
  /** The length the sender announced, to refuse a file that is too large before it is sent. */
  readonly declaredBytes: number | undefined;
  readonly body: AsyncIterable<Uint8Array>;
}

export interface StoredRunFile {
  readonly uri: string;
  readonly sha256: string;
  readonly mimeType: string;
  readonly bytes: number;
}

const SAFE_NAME = /^[A-Za-z0-9][\w.-]{0,199}$/;
const MIME = /^[a-z0-9][\w.+-]{0,63}\/[a-z0-9][\w.+-]{0,127}$/;

const refuse = (code: ControlPlaneError["code"], message: string) => new ControlPlaneError({ code, message });

/** The attempt's folder, made if missing. A run folder that links out of the artifacts root is refused. */
const attemptFolder = (artifactsRoot: string, runId: string, attempt: number): Effect.Effect<string, ControlPlaneError> =>
  Effect.try({
    try: () => {
      const folder = join(resolve(artifactsRoot), runId, `attempt-${attempt}`);
      mkdirSync(folder, { recursive: true });
      return { folder, inside: realpathSync(folder).startsWith(`${realpathSync(artifactsRoot)}${sep}`) };
    },
    catch: (err) => refuse("external_error", `Could not make the run's folder: ${String(err)}`),
  }).pipe(
    Effect.flatMap(({ folder, inside }) =>
      inside ? Effect.succeed(folder) : Effect.fail(refuse("bad_request", "The run's folder leaves the artifacts root")),
    ),
  );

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
 * Where the published file with this `file://` address is now, for the worker that holds the attempt.
 * Its workflow may have been given the file of any run, such as a child's.
 */
export const locateForWorker = (
  deps: Pick<ControlPlaneDeps, "db" | "runArtifacts" | "artifactsRoot" | "r2Config">,
  { uri, ...lease }: { readonly workerId: string; readonly runId: string; readonly attempt: number; readonly uri: string },
): Effect.Effect<ArtifactSource, ControlPlaneError> =>
  Effect.gen(function* () {
    if (!holdsRunLease(deps.db.orm, { ...lease, at: new Date().toISOString() })) {
      return yield* refuse("conflict", `Worker ${lease.workerId} does not hold attempt ${lease.attempt} of run ${lease.runId}`);
    }
    const path = uri.startsWith("file://") ? uri.slice("file://".length) : "";
    if (!publishedFileAt(path)) return yield* refuse("bad_request", "Not the address of a published file");
    return yield* locatePublishedPath(deps, path);
  });

/** Store a file for the attempt the worker holds. Sending the same file again answers the same artifact. */
export const receiveRunFile = (
  deps: Pick<ControlPlaneDeps, "db" | "configStore" | "artifactsRoot" | "r2Config" | "runArtifacts">,
  upload: RunFileUpload,
): Effect.Effect<StoredRunFile, ControlPlaneError> =>
  Effect.gen(function* () {
    const { runId, workerId, attempt, name, body } = upload;
    if (!isSafeRunId(runId)) return yield* refuse("bad_request", "Unsafe run id");
    if (!SAFE_NAME.test(name) || name.includes("..")) {
      return yield* refuse("bad_request", "Unsafe file name: use letters, digits, dot, dash and underscore");
    }
    if (!Number.isSafeInteger(attempt) || attempt < 1) return yield* refuse("bad_request", "attempt must be a whole number from 1");
    const sha256 = upload.sha256.toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(sha256)) return yield* refuse("bad_request", "The file's sha256 is missing or malformed");
    const declaredMime = upload.mimeType?.split(";")[0]?.trim().toLowerCase() ?? "";
    const mimeType = MIME.test(declaredMime) ? declaredMime : "application/octet-stream";

    const holdsLease = () => holdsRunLease(deps.db.orm, { runId, workerId, attempt, at: new Date().toISOString() });
    const lost = () => refuse("conflict", `Worker ${workerId} does not hold attempt ${attempt} of run ${runId}`);
    // Before anything is received, so a caller without the lease cannot fill the disk.
    if (!holdsLease()) return yield* lost();
    const maxBytes = deps.configStore.getConfig().storage.workerUploadMaxMb * 1024 * 1024;
    if ((upload.declaredBytes ?? 0) > maxBytes) return yield* refuse("payload_too_large", `The file exceeds ${maxBytes} bytes`);

    const folder = yield* attemptFolder(deps.artifactsRoot, runId, attempt);
    const partial = join(folder, `.${randomUUID()}.part`);
    const { r2Config } = deps;
    const key = `runs/${runId}/attempt-${attempt}/${name}`;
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
          const stored: StoredRunFile = { uri, sha256, mimeType, bytes: received.bytes };
          // An artifact's bytes never change once recorded.
          const recorded = yield* deps.runArtifacts.listForRun(runId).pipe(Effect.mapError(fromDomainError));
          if (recorded.some((artifact) => artifact.uri === uri && artifact.sha256 !== sha256)) {
            return yield* refuse("bad_request", `This attempt already has another file named ${name}`);
          }
          if (r2Config) {
            yield* putR2File({ cfg: r2Config, key, path: partial, sha256, bytes: received.bytes, contentType: mimeType }).pipe(
              Effect.mapError(({ message }) => refuse("external_error", message)),
            );
          }
          // The lease may have moved on while the file was on its way.
          const kept = yield* deps.db.withImmediateTx(() => {
            if (!holdsLease()) return false;
            if (!r2Config) renameSync(partial, target);
            recordStepOutput(deps.db.orm, { runId, ...stored }, new Date().toISOString());
            return true;
          });
          return kept ? stored : yield* lost();
        }),
      (file) =>
        Effect.promise(() => file.close().then(() => rm(partial, { force: true }))).pipe(
          Effect.catchCause((cause) => Effect.logWarning(`Could not remove ${partial}`, cause)),
        ),
    );
  });
