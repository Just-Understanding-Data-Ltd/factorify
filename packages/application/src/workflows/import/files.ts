/** The finished files of the runs that are taken: which there are, and their way into the artifacts folder of this control plane. */
import { constants, type Dirent, existsSync, lstatSync, readdirSync, statfsSync } from "node:fs";
import { copyFile, stat, utimes } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isPublishedFolder, keepFile, publishedFileAt, publishedPath, readStoredRows, recordsOfPublished, sha256OfFile } from "@domains/factory-runs";
import { attempt, type ControlPlaneError, refuse } from "@factorify/runtime";
import { Effect } from "effect";
import { controlPlaneSchema } from "../../platform/db/schema";
import type { Databases, SortedRuns } from "./rows";

interface FileToCopy {
  readonly path: string;
  readonly bytes: number;
  /** The hashes that the other recorded of it. */
  readonly recorded: ReadonlyArray<string>;
}

export interface FilePlan {
  readonly copy: ReadonlyArray<FileToCopy>;
  /** Files as large as the one of their name that is here, as an import that did not finish leaves them. */
  readonly here: ReadonlyArray<FileToCopy>;
  /** Files that have another content here. */
  readonly clashes: ReadonlyArray<string>;
  /** Files that a run which is taken names, and that are in neither folder. */
  readonly missing: ReadonlyArray<string>;
  /** The addresses of such files that are only in a bucket of R2 which this control plane does not use. */
  readonly inOtherBuckets: ReadonlyArray<string>;
  /** What the disk lacks to hold them all. */
  readonly bytesShort: number;
}

/** Only as many at a time as a disk does well. */
const COPIES_AT_ONCE = 4;

/** The folders in a folder. A link is none, so none is followed. */
const foldersIn = (folder: string): ReadonlyArray<string> => entriesIn(folder).filter((entry) => entry.isDirectory()).map(({ name }) => name);
const entriesIn = (folder: string): ReadonlyArray<Dirent> => (existsSync(folder) ? readdirSync(folder, { withFileTypes: true }) : []);

const sizeOf = (path: string): number | undefined => lstatSync(path, { throwIfNoEntry: false })?.size;

const freeBytes = (folder: string): number => {
  if (!existsSync(folder)) return freeBytes(dirname(folder));
  const { bavail, bsize } = statfsSync(folder);
  return bavail * bsize;
};

/** The bucket that an address in R2 names. */
const bucketOf = (uri: string): string | undefined => /^r2:\/\/([^/]+)\//.exec(uri)?.[1];

/** `folder` is the other's artifacts folder, or a copy of it. Without one, the files that runs name are missing unless they are here. */
export const planFiles = (
  { from, to }: Databases,
  { runs }: SortedRuns,
  { folder, artifactsRoot, r2Bucket }: { readonly folder: string | undefined; readonly artifactsRoot: string; readonly r2Bucket: string | undefined },
): Effect.Effect<FilePlan, ControlPlaneError> =>
  attempt("read files", () => {
    const copy: Array<FileToCopy> = [];
    const here: Array<FileToCopy> = [];
    const clashes: Array<string> = [];
    const there = new Set<string>();
    for (const runId of folder === undefined ? [] : foldersIn(folder)) {
      const run = runs.get(runId);
      if (folder === undefined || run === undefined) continue;
      for (const within of foldersIn(join(folder, runId)).filter(isPublishedFolder)) {
        // A run that is here may have gone on here, and an attempt that it has yet to make is none of the other's.
        if (!run.taken && Number(within.replace("attempt-", "")) > run.attempts) continue;
        for (const entry of entriesIn(join(folder, runId, within))) {
          const file = entry.isFile() ? publishedFileAt(`${runId}/${within}/${entry.name}`) : undefined;
          if (!file) continue;
          const path = publishedPath(file);
          there.add(path);
          const found = { path, bytes: sizeOf(join(folder, path)) ?? 0, recorded: recordsOfPublished(from, file).named.map(({ sha256 }) => sha256) };
          const ours = sizeOf(join(artifactsRoot, path));
          if (ours === undefined) {
            // One of a run that is here may have moved to R2 since.
            if (run.taken || r2Bucket === undefined || !recordsOfPublished(to, file).named.some(({ uri }) => bucketOf(uri) === r2Bucket)) copy.push(found);
          } else if (run.taken) {
            if (ours === found.bytes) here.push(found);
            else clashes.push(path);
          }
        }
      }
    }

    const missing = new Set<string>();
    const inOtherBuckets = new Set<string>();
    for (const batch of readStoredRows(from, controlPlaneSchema.artifacts)) {
      for (const { run_id, uri } of batch) {
        if (typeof uri !== "string" || !runs.get(String(run_id))?.taken) continue;
        const bucket = bucketOf(uri);
        if (bucket === undefined ? !uri.startsWith("file://") : bucket === r2Bucket) continue;
        const file = publishedFileAt(uri);
        const path = file ? publishedPath(file) : uri;
        if (there.has(path) || (file && existsSync(join(artifactsRoot, path)))) continue;
        if (bucket === undefined) missing.add(path);
        else inOtherBuckets.add(uri);
      }
    }
    const bytes = copy.reduce((sum, file) => sum + file.bytes, 0);
    return { copy, here, clashes, missing: [...missing], inOtherBuckets: [...inOtherBuckets], bytesShort: bytes === 0 ? 0 : Math.max(0, bytes - freeBytes(artifactsRoot)) };
  });

/** Copies the files, and checks those that are here. What was copied before a failure stays, and need not be copied again. */
export const copyFiles = (folder: string, artifactsRoot: string, { copy, here }: FilePlan): Effect.Effect<void, ControlPlaneError> => {
  const about = ({ path, recorded }: FileToCopy) => {
    const failed = (why: string) => refuse("external_error", `${path} could not be copied: ${why}`);
    const work = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: (err) => failed(String(err)) });
    const hashOf = (file: string) => sha256OfFile(file).pipe(Effect.mapError(failed));
    const [source, target] = [join(folder, path), join(artifactsRoot, path)];
    /** Whether a file holds what was recorded or, where nothing was, what the other has. */
    const isRight = (file: string) =>
      Effect.flatMap(hashOf(file), (hash) => (recorded.length > 0 ? Effect.succeed(recorded.includes(hash)) : Effect.map(hashOf(source), (other) => other === hash)));
    return { source, target, failed, work, isRight };
  };
  const check = Effect.fnUntraced(function* (file: FileToCopy) {
    const { target, isRight } = about(file);
    if (!(yield* isRight(target))) return yield* refuse("conflict", `${target} has another content than the file of that name of the other control plane.`);
  });
  const copyOne = Effect.fnUntraced(function* (file: FileToCopy) {
    const { source, target, failed, work, isRight } = about(file);
    yield* keepFile(
      dirname(target),
      Effect.fnUntraced(function* (partial) {
        yield* work(() => copyFile(source, partial, constants.COPYFILE_FICLONE));
        if (!(yield* isRight(partial))) return yield* failed("it does not hold what was recorded of it when it was made. Copy the folder again, or take the file out of it to go on without it.");
        // Its age says when it may move to R2.
        const { atime, mtime } = yield* work(() => stat(source));
        yield* work(() => utimes(partial, atime, mtime));
        return { name: basename(target) };
      }),
    ).pipe(Effect.mapError((error) => (typeof error === "string" ? failed(error) : error)));
  });
  const atOnce = { concurrency: COPIES_AT_ONCE, discard: true };
  return Effect.forEach(here, check, atOnce).pipe(Effect.andThen(Effect.forEach(copy, copyOne, atOnce)));
};
