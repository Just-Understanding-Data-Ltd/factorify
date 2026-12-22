/**
 * Moving the finished files of closed runs from the artifacts folder to R2. A file leaves the disk only
 * after R2 has given the same bytes back and every record of it names the copy there. Whatever stops a
 * move half way, the file can still be read and a later pass can finish the job.
 */
import { lstatSync, realpathSync, rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { sql, type SQL } from "drizzle-orm";
import { Data, Effect, Schema } from "effect";
import { sqliteAttempt, type ControlPlaneSqlite } from "@tx-agent-kit/runtime";
import { isPublishedFolder, publishedPath, publishedR2Key, type PublishedFile } from "./published-file";
import { putR2File, type R2S3Config, sha256OfFile, sha256OfR2Object } from "./r2-s3";
import { closedStatusList } from "./run-retention";
import { artifacts } from "./schema";

export class LocalFilesError extends Data.TaggedError("LocalFilesError")<{
  readonly code: "conflict" | "db_error";
  readonly message: string;
}> {}

const attempt = sqliteAttempt((failure) => new LocalFilesError(failure));

/** R2 takes no more than this in one upload. */
const MAX_UPLOAD_BYTES = 5 * 1024 ** 3;

/**
 * A closed run `r` whose whole tree is closed too: a parent or child that is still open may yet read
 * the files the run handed it.
 */
const isSettled = sql`r.status IN (${closedStatusList}) AND NOT EXISTS (
  SELECT 1 FROM factory_runs relative
  WHERE (relative.id = COALESCE(r.root_run_id, r.id) OR relative.root_run_id = COALESCE(r.root_run_id, r.id))
    AND relative.status NOT IN (${closedStatusList}))`;

const SettledRunRows = Schema.Array(Schema.Struct({ id: Schema.String, closedAt: Schema.String }));
export type SettledRun = (typeof SettledRunRows.Type)[number];

const settledRuns = (db: ControlPlaneSqlite, runIds: ReadonlyArray<string>): ReadonlyArray<SettledRun> =>
  Schema.decodeUnknownSync(SettledRunRows)(
    db.all(sql`SELECT r.id AS id, r.updated_at AS closedAt FROM factory_runs r
      WHERE r.id IN (SELECT value FROM json_each(${JSON.stringify(runIds)})) AND ${isSettled}
      ORDER BY r.updated_at, r.id`),
  );

/** Of these names, the runs whose files may move, the one closed longest ago first. */
export const listSettledRuns = (
  db: ControlPlaneSqlite,
  runIds: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<SettledRun>, LocalFilesError> => attempt("all", () => settledRuns(db, runIds));

/** Whether an address names this file, whatever the path to the artifacts folder was on the machine that wrote it. */
const names = (column: SQL, file: PublishedFile): SQL => {
  const tail = `/${publishedPath(file)}`;
  return sql`(${column} LIKE 'file://%' OR ${column} LIKE 'r2://%') AND substr(${column}, ${-tail.length}) = ${tail}`;
};

/** What the file was recorded as, by any run: a parent records what its child returned as its own. */
const recordsOf = (db: ControlPlaneSqlite, file: PublishedFile) =>
  db.select({ sha256: artifacts.sha256, mimeType: artifacts.mime_type }).from(artifacts).where(names(sql`${artifacts.uri}`, file)).all();

/** Make every record of the file name its copy in R2. */
const pointToR2 = (db: ControlPlaneSqlite, file: PublishedFile, copy: { readonly bucket: string; readonly sha256: string }): void => {
  const key = publishedR2Key(file);
  const uri = `r2://${copy.bucket}/${key}`;
  db.update(artifacts).set({ backend: "cloudflare-r2", storage_key: key, uri }).where(names(sql`${artifacts.uri}`, file)).run();
  db.run(sql`UPDATE factory_runs SET final_artifact_uri = ${uri}
    WHERE ${names(sql`final_artifact_uri`, file)} AND COALESCE(final_artifact_sha256, ${copy.sha256}) = ${copy.sha256}`);
};

/** What tells a file apart from itself after a change. Undefined for a link, or for what only a link leads to. */
const markOf = (path: string): { readonly mark: string; readonly bytes: number; readonly changedMs: number } | undefined => {
  try {
    const stat = lstatSync(path, { bigint: true });
    return stat.isFile() && realpathSync(path) === path
      ? { mark: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":"), bytes: Number(stat.size), changedMs: Number(stat.mtimeMs > stat.ctimeMs ? stat.mtimeMs : stat.ctimeMs) }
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

/** Point the records to R2 and delete the local file, with nothing able to come between the last checks and the deletion. */
const finishMove = (
  db: ControlPlaneSqlite,
  { path, file, bucket, sha256, mark, bytes }: {
    readonly path: string;
    readonly file: PublishedFile;
    readonly bucket: string;
    readonly sha256: string;
    readonly mark: string;
    readonly bytes: number;
  },
): MoveOutcome => {
  const stopped = db.transaction(
    (tx): MoveOutcome | undefined => {
      if (settledRuns(tx, [file.runId]).length === 0) return { kind: "skipped" };
      if (markOf(path)?.mark !== mark) return refused("it changed while it was being moved");
      if (recordsOf(tx, file).some((record) => record.sha256 !== sha256)) return refused("its record has another sha256");
      pointToR2(tx, file, { bucket, sha256 });
      return undefined;
    },
    { behavior: "immediate" },
  );
  if (stopped) return stopped;
  try {
    unlinkSync(path);
    return { kind: "moved", bytes };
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
    const { mark, bytes } = found;
    if (bytes > MAX_UPLOAD_BYTES) return refused("it is larger than the 5 GiB R2 takes in one upload");
    const sha256 = yield* sha256OfFile(path);
    const records = yield* attempt("all", () => recordsOf(db, file));
    if (records.some((record) => record.sha256 !== sha256)) return refused("its record has another sha256");

    const object = { cfg: r2, key: publishedR2Key(file), bytes };
    // A pass that was cut off may have uploaded it already.
    const there = yield* sha256OfR2Object(object);
    if (there === undefined) {
      yield* putR2File({ ...object, path, sha256, contentType: records[0]?.mimeType ?? "application/octet-stream" });
      if ((yield* sha256OfR2Object(object)) !== sha256) return refused("R2 did not give the same bytes back");
    } else if (there !== sha256) {
      return refused("R2 has a different file under its name");
    }
    return yield* attempt("tx", () => finishMove(db, { path, file, bucket: r2.bucket, sha256, mark, bytes }));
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
    if (settledRuns(db, [run.runId]).length === 0) return;
    const runFolder = join(run.root, run.runId);
    for (const folder of run.folders.filter(isPublishedFolder)) removeIfEmpty(join(runFolder, folder));
    removeIfEmpty(runFolder);
  });
