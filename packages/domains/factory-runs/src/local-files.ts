/**
 * Moving the finished files of closed runs from the artifacts folder to R2. A file leaves the disk only
 * after R2 has given the same bytes back and every record of it names the copy there. Whatever stops a
 * move half way, the file can still be read and a later pass can finish the job.
 */
import { lstatSync, realpathSync, rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { inArray, sql } from "drizzle-orm";
import { Data, Effect, Schema } from "effect";
import { sqliteAttempt, type ControlPlaneSqlite } from "@factorify/runtime";
import { mimeTypeOf } from "@factorify/sdk/protocol";
import { isPublishedFolder, publishedPath, publishedR2Key, type PublishedFile } from "./published-file";
import { putR2File, type R2S3Config, sha256OfFile, sha256OfR2Object } from "./r2-s3";
import { recordArtifact, recordsOfPublished } from "./run-artifacts";
import { TERMINAL_RUN_STATUSES } from "./run-state-machine";
import { artifacts } from "./schema";

export class LocalFilesError extends Data.TaggedError("LocalFilesError")<{
  readonly code: "conflict" | "db_error";
  readonly message: string;
}> {}

const attempt = sqliteAttempt((failure) => new LocalFilesError(failure));

/** R2 takes no more than this in one upload. */
const MAX_UPLOAD_BYTES = 5 * 1024 ** 3;

const SettledRunRows = Schema.Array(Schema.Struct({ id: Schema.String, closedAt: Schema.String, twin: Schema.NullOr(Schema.String) }));
type SettledRun = (typeof SettledRunRows.Type)[number];

/**
 * Of these runs, those that are closed and whose whole tree is closed too: a parent or child that is
 * still open may yet read the files the run handed it. `twin` is a run whose id differs only in case, so
 * that on a disk which ignores case both keep their files in one folder.
 *
 * Only the trees of these runs are read, each once. `+` keeps SQLite from starting with every closed run.
 */
const settledRuns = (db: ControlPlaneSqlite, runIds: ReadonlyArray<string>): ReadonlyArray<SettledRun> =>
  Schema.decodeUnknownSync(SettledRunRows)(
    db.all(sql`WITH asked AS MATERIALIZED (
        SELECT id, updated_at, COALESCE(root_run_id, id) AS root FROM factory_runs
        WHERE id IN (SELECT value FROM json_each(${JSON.stringify(runIds)})) AND +status IN ${TERMINAL_RUN_STATUSES})
      SELECT asked.id AS id, asked.updated_at AS closedAt,
        (SELECT other.id FROM factory_runs other WHERE other.id COLLATE NOCASE = asked.id AND other.id <> asked.id LIMIT 1) AS twin
      FROM asked
      WHERE asked.root NOT IN (
        SELECT COALESCE(o.root_run_id, o.id) FROM factory_runs o
        WHERE (o.root_run_id IN (SELECT root FROM asked) OR o.id IN (SELECT root FROM asked)) AND +o.status NOT IN ${TERMINAL_RUN_STATUSES})`),
  );

/** Asked about in one query, so that a disk with very many runs holds nothing else up. */
const RUNS_PER_QUERY = 1000;

/** Of these names, the runs whose files may move, the one closed longest ago first. */
export const listSettledRuns = (
  db: ControlPlaneSqlite,
  runIds: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<SettledRun>, LocalFilesError> =>
  Effect.gen(function* () {
    const found: Array<SettledRun> = [];
    for (let from = 0; from < runIds.length; from += RUNS_PER_QUERY) {
      found.push(...(yield* attempt("all", () => settledRuns(db, runIds.slice(from, from + RUNS_PER_QUERY)))));
      yield* Effect.yieldNow;
    }
    return found.sort((a, b) => a.closedAt.localeCompare(b.closedAt) || a.id.localeCompare(b.id));
  });

interface R2Copy {
  readonly bucket: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly writtenAt: string;
}

/** Make every record of the file name its copy in R2, and make one when its run has none, or nothing would say where it went. */
const pointToR2 = (db: ControlPlaneSqlite, file: PublishedFile, { bucket, sha256, bytes, writtenAt }: R2Copy): void => {
  const key = publishedR2Key(file);
  const uri = `r2://${bucket}/${key}`;
  const { named } = recordsOfPublished(db, file);
  db.update(artifacts).set({ backend: "cloudflare-r2", storage_key: key, uri }).where(inArray(artifacts.id, named.map(({ id }) => id))).run();
  if (!named.some((record) => record.run_id === file.runId)) {
    recordArtifact(
      db,
      {
        runId: file.runId,
        filename: file.name,
        mimeType: mimeTypeOf(file.name),
        backend: "cloudflare-r2",
        storageKey: key,
        uri,
        sha256,
        bytes,
        retentionClass: file.folder === "attachments" ? "attachment" : "final",
      },
      // Not now, or it would be served in place of a newer file of the same name.
      writtenAt,
    );
  }
  // A run that ended with the file has a record of it too.
  const tail = `/${publishedPath(file)}`;
  db.run(sql`UPDATE factory_runs SET final_artifact_uri = ${uri}
    WHERE id IN (SELECT value FROM json_each(${JSON.stringify([file.runId, ...named.map((record) => record.run_id)])}))
      AND substr(final_artifact_uri, ${-tail.length}) = ${tail} AND COALESCE(final_artifact_sha256, ${sha256}) = ${sha256}`);
};

/** What tells a file apart from itself after a change. Undefined for a link, or for what only a link leads to. */
const markOf = (path: string): { readonly mark: string; readonly bytes: number; readonly changedMs: number; readonly writtenAt: string } | undefined => {
  try {
    const stat = lstatSync(path, { bigint: true });
    return stat.isFile() && realpathSync(path) === path
      ? { mark: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":"), bytes: Number(stat.size), changedMs: Number(stat.mtimeMs > stat.ctimeMs ? stat.mtimeMs : stat.ctimeMs), writtenAt: stat.mtime.toISOString() }
      : undefined;
  } catch {
    return undefined;
  }
};

export type MoveOutcome =
  | { readonly kind: "moved"; readonly bytes: number }
  /** The run was opened again, or the file has gone or has only just been written: nothing is wrong. */
  | { readonly kind: "skipped" }
  /** Something is wrong with this file, which stays where it is. */
  | { readonly kind: "refused"; readonly reason: string }
  /** R2 did not do its part, so the next file would fare no better. */
  | { readonly kind: "failed"; readonly reason: string };

const refused = (reason: string): MoveOutcome => ({ kind: "refused", reason });

export interface MoveLocalFileInput {
  /** The artifacts folder, with no link in its path. */
  readonly root: string;
  readonly file: PublishedFile;
  readonly r2: R2S3Config;
  /** A file written since then may not be complete. */
  readonly quietSince: Date;
}

/** What keeps the file on the disk, as far as the database knows. */
const obstacle = (db: ControlPlaneSqlite, file: PublishedFile, sha256?: string): MoveOutcome | undefined => {
  const [run] = settledRuns(db, [file.runId]);
  if (!run) return { kind: "skipped" };
  if (run.twin !== null) return refused(`on a disk that ignores case, run ${run.twin} has the same folder`);
  const { named, lookalikes } = recordsOfPublished(db, file);
  if (lookalikes[0]) return refused(`on a disk that ignores case, ${lookalikes[0].uri} is the same file`);
  return sha256 !== undefined && named.some((record) => record.sha256 !== sha256) ? refused("its record has another sha256") : undefined;
};

/** Point the records to R2 and delete the local file, with nothing able to come between the last checks and the deletion. */
const finishMove = (
  db: ControlPlaneSqlite,
  { path, file, mark, copy }: { readonly path: string; readonly file: PublishedFile; readonly mark: string; readonly copy: R2Copy },
): MoveOutcome => {
  const stopped = db.transaction(
    (tx): MoveOutcome | undefined => {
      const inTheWay = obstacle(tx, file, copy.sha256);
      if (inTheWay) return inTheWay;
      if (markOf(path)?.mark !== mark) return refused("it changed while it was being moved");
      pointToR2(tx, file, copy);
      return undefined;
    },
    { behavior: "immediate" },
  );
  if (stopped) return stopped;
  try {
    unlinkSync(path);
    return { kind: "moved", bytes: copy.bytes };
  } catch (err) {
    return refused(`it is in R2, but the local copy could not be deleted: ${String(err)}`);
  }
};

/** Move one file. Anything but `moved` leaves it on the disk. */
export const moveLocalFile = (
  db: ControlPlaneSqlite,
  { root, file, r2, quietSince }: MoveLocalFileInput,
): Effect.Effect<MoveOutcome, LocalFilesError> =>
  Effect.gen(function* () {
    const path = join(root, publishedPath(file));
    const found = markOf(path);
    if (!found || found.changedMs > quietSince.getTime()) return { kind: "skipped" } as const;
    const { mark, bytes, writtenAt } = found;
    // Before the file is read: the run may have been opened since the pass began.
    const inTheWay = yield* attempt("all", () => obstacle(db, file));
    if (inTheWay) return inTheWay;
    if (bytes > MAX_UPLOAD_BYTES) return refused("it is larger than the 5 GiB R2 takes in one upload");
    const sha256 = yield* sha256OfFile(path);
    const otherFile = yield* attempt("all", () => obstacle(db, file, sha256));
    if (otherFile) return otherFile;

    const object = { cfg: r2, key: publishedR2Key(file), bytes };
    // A pass that was cut off may have uploaded it already.
    const there = yield* sha256OfR2Object(object);
    if (there === undefined) {
      yield* putR2File({ ...object, path, sha256, contentType: mimeTypeOf(file.name) });
      if ((yield* sha256OfR2Object(object)) !== sha256) return refused("R2 did not give the same bytes back");
    } else if (there !== sha256) {
      return refused("R2 has a different file under its name");
    }
    return yield* attempt("tx", () => finishMove(db, { path, file, mark, copy: { bucket: r2.bucket, sha256, bytes, writtenAt } }));
  }).pipe(
    Effect.catchTag("R2S3Error", ({ message }) => Effect.succeed<MoveOutcome>({ kind: "failed", reason: message })),
    Effect.catchIf(
      (error) => typeof error === "string",
      (error) => Effect.succeed(refused(`it could not be read: ${error}`)),
    ),
  );

const removeIfEmpty = (folder: string): void => {
  try {
    rmdirSync(folder);
  } catch {
    // Something is still in it, or it has gone.
  }
};

/** Remove the folders of a run that hold nothing any more. */
export const removeEmptiedFolders = (
  db: ControlPlaneSqlite,
  run: { readonly root: string; readonly runId: string; readonly folders: ReadonlyArray<string> },
): Effect.Effect<void, LocalFilesError> =>
  attempt("all", () => {
    const [settled] = settledRuns(db, [run.runId]);
    if (settled?.twin !== null) return;
    const runFolder = join(run.root, run.runId);
    for (const folder of run.folders.filter(isPublishedFolder)) removeIfEmpty(join(runFolder, folder));
    removeIfEmpty(runFolder);
  });
