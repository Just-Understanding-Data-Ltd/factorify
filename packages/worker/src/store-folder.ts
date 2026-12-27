/**
 * Keeping a folder of this machine in the bucket, so that its copy here can go. Each file is read back from
 * the bucket and compared with the one on the disk before anything is removed.
 */
import { lstat, readdir, readlink, rm } from "node:fs/promises";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { openR2ObjectStream, putR2Buffer, putR2File, type R2S3Config, sha256OfFile, sha256OfR2Object } from "@factorify/application/control-plane/worker";
import { type FolderToStore, StepError } from "@factorify/sdk";
import { mimeTypeOf, type StoredFolder } from "@factorify/sdk/protocol";
import { Effect } from "effect";

/** R2 takes at most 5 GiB in one upload. */
const MOST_BYTES = 4.9 * 1024 ** 3;
/** So many files are on their way at a time. */
const AT_ONCE = 4;
const NAME = /^[\w.-]+(\/[\w.-]+)*$/;

interface FoundFile {
  /** Its path in the folder, with "/" between its parts. */
  readonly path: string;
  readonly bytes: number;
  readonly changedAt: number;
}

interface Found {
  readonly files: ReadonlyArray<FoundFile>;
  /** Links are kept as what they point to, and never followed. */
  readonly links: ReadonlyArray<{ readonly path: string; readonly to: string }>;
  /** What is neither a file, a folder nor a link. */
  readonly others: ReadonlyArray<string>;
}

const refused = (signature: string, message: string, retryable = false) => new StepError({ signature, message, ...(retryable ? { retryable } : {}) });

const byPath = (a: { readonly path: string }, b: { readonly path: string }) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/** All that a folder holds, in the order of its paths. */
const contentsOf = (folder: string): Effect.Effect<Found, StepError> =>
  Effect.tryPromise({
    try: async () => {
      if (!(await lstat(folder)).isDirectory()) throw new Error("it is not a folder");
      const files: Array<FoundFile> = [];
      const links: Array<{ path: string; to: string }> = [];
      const others: Array<string> = [];
      for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
        if (entry.isDirectory()) continue;
        const real = join(entry.parentPath, entry.name);
        const path = relative(folder, real).split(sep).join("/");
        if (entry.isSymbolicLink()) links.push({ path, to: await readlink(real) });
        else if (entry.isFile()) {
          const { size, mtimeMs } = await lstat(real);
          files.push({ path, bytes: size, changedAt: mtimeMs });
        } else others.push(path);
      }
      return { files: files.sort(byPath), links: links.sort(byPath), others };
    },
    catch: (why) => refused("folder_missing", `Could not read the folder "${folder}": ${why instanceof Error ? why.message : String(why)}`),
  });

const some = (paths: ReadonlyArray<string>): string => `${paths.slice(0, 3).join(", ")}${paths.length > 3 ? ` and ${paths.length - 3} more` : ""}`;

/** Where a folder is kept, and what holds for it there. */
interface Bucket {
  /** The bucket of this worker, when it has one. */
  readonly r2: R2S3Config | undefined;
  /** The folder the step works in, which is never removed from under it. */
  readonly stepFolder: string;
  /** The largest file the bucket takes in one upload. */
  readonly mostBytes?: number;
}

/**
 * Keep a folder in the bucket under `folders/<as>/`, with a list of its files, their sizes and hashes beside
 * it. A file that the bucket has already is not sent again, but read back like every other. With `thenRemove`
 * the folder goes from this machine, and only when each file came back with the bytes that the disk has and
 * nothing in the folder changed meanwhile.
 */
export const storeFolder = ({ r2, stepFolder, mostBytes = MOST_BYTES }: Bucket, { folder, as, thenRemove = false }: FolderToStore): Effect.Effect<StoredFolder, StepError> =>
  Effect.gen(function* () {
    if (r2 === undefined) {
      return yield* refused("no_bucket", "This worker has no bucket to keep a folder in. Start it with R2_ACCOUNT_ID, R2_BUCKET, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY.");
    }
    if (!NAME.test(as) || as.split("/").some((part) => /^\.+$/.test(part))) {
      return yield* refused("folder_name", `A folder cannot be kept as "${as}". Give it names of letters, digits, ".", "-" and "_", with "/" between them, as in "renders/2026-10".`);
    }
    if (!isAbsolute(folder)) return yield* refused("folder_missing", `"${folder}" is no absolute path. Say where on this machine the folder is.`);
    const here = resolve(folder);
    if (thenRemove && (here === parse(here).root || `${resolve(stepFolder)}${sep}`.startsWith(`${here}${sep}`))) {
      return yield* refused("folder_in_use", `"${folder}" holds the folder this step works in, so it cannot be removed. Keep it without thenRemove, or name a folder beside it.`);
    }

    const before = yield* contentsOf(here);
    if (before.others.length > 0) {
      return yield* refused("folder_not_storable", `"${folder}" holds what is neither a file, a folder nor a link, which a bucket cannot keep: ${some(before.others)}. Nothing was sent.`);
    }
    const tooLarge = before.files.filter(({ bytes }) => bytes > mostBytes).map(({ path }) => path);
    if (tooLarge.length > 0) {
      return yield* refused("file_too_large", `"${folder}" holds files the bucket does not take in one upload: ${some(tooLarge)}. Nothing was sent. Split them or leave them out.`);
    }

    const prefix = `folders/${as}/`;
    const notSent = (path: string) => (why: { readonly message: string }) => refused("folder_not_sent", `Could not keep "${path}" of "${folder}" in the bucket: ${why.message}. Nothing was removed.`, true);
    const keep = ({ path, bytes }: FoundFile) =>
      Effect.gen(function* () {
        const real = join(here, ...path.split("/"));
        const sha256 = yield* Effect.mapError(sha256OfFile(real), (why) => refused("folder_unreadable", `Could not read "${path}" of "${folder}": ${why}. Nothing was removed.`));
        const key = `${prefix}${path}`;
        const cameBack = Effect.map(sha256OfR2Object({ cfg: r2, key, bytes }), (back) => back === sha256);
        const there = yield* openR2ObjectStream({ cfg: r2, key, method: "HEAD" });
        // What an earlier try got there is not sent again.
        if (there.status === 200 && Number(there.contentLength) === bytes && (yield* cameBack)) return { path, bytes, sha256 };
        yield* putR2File({ cfg: r2, key, path: real, sha256, bytes, contentType: mimeTypeOf(real) });
        if (yield* cameBack) return { path, bytes, sha256 };
        return yield* refused("folder_not_kept", `The bucket gave other bytes back for "${path}" of "${folder}" than the disk has. Nothing was removed.`, true);
      }).pipe(Effect.catchTag("R2S3Error", (why) => Effect.fail(notSent(path)(why))));
    const files = yield* Effect.forEach(before.files, keep, { concurrency: AT_ONCE });

    // The list comes last: a folder that has one is there whole.
    const list = Buffer.from(JSON.stringify({ files, links: before.links }));
    const manifest = yield* putR2Buffer({ cfg: r2, key: `folders/${as}.manifest.json`, body: list, contentType: "application/json" }).pipe(Effect.mapError(notSent("the list of files")));
    const stored = { uri: `r2://${r2.bucket}/${prefix}`, manifest: manifest.uri, files: files.length, bytes: files.reduce((sum, { bytes }) => sum + bytes, 0) };
    if (!thenRemove) return { ...stored, removed: false };

    const after = yield* contentsOf(here);
    if (JSON.stringify([after.files, after.links, after.others]) !== JSON.stringify([before.files, before.links, before.others])) {
      return yield* refused("folder_changed", `"${folder}" changed while it was kept in the bucket, so it stays on this machine. Keep it again once nothing writes to it.`);
    }
    yield* Effect.tryPromise({
      try: () => rm(here, { recursive: true, force: true }),
      catch: (why) => refused("folder_not_removed", `"${folder}" is in the bucket whole, but could not be removed from this machine: ${why instanceof Error ? why.message : String(why)}`),
    });
    return { ...stored, removed: true };
  });
