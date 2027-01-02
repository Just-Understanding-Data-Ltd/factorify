import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { Cause, Clock, Effect, Option, Schedule, Schema, Semaphore } from "effect";
import type { AuditLog } from "@domains/audit";
import { deleteR2Object, isPartial, keepFile, keysOfBackups, listR2Objects, putR2File, type R2S3Config, sha256OfFile } from "@domains/factory-runs";
import type { ConfigStore } from "../platform/config-store";
import type { Instrumentation } from "../platform/instrumentation";
import { copyAndCheck, type SqliteDb } from "../platform/db/sqlite";
import { attempt, type ControlPlaneError, isRecent, refuse } from "@factorify/runtime";

/** Where copies of the database are in the bucket. */
const R2_BACKUPS_PREFIX = "backups/sqlite/";

/** What the event of a copy says in place of its key in R2 when it is on this disk. */
const ON_THIS_DISK = "local";

/** A backup that failed is tried again after an hour, however rare backups are. */
const HOUR_MS = 3_600_000;

/** Local copies kept when R2 is not configured. */
const LOCAL_BACKUPS_KEPT = 24;

/** What a copy is called: by when it was made, so names sort by time. */
const nameNow = (): string => `factorify-${new Date().toISOString().replace(/[:.]/g, "-")}.db`;
const COPY = /^factorify-\d{4}(-\d\d){2}T(\d\d-){3}\d{3}Z\.db$/;

/**
 * The older copies in the bucket that may go now that there is a new one, the oldest first: all but the newest of
 * those that `made` names. Whatever else is there is somebody else's, or was made after the copy that this database
 * was put back from.
 */
const expiredCopies = (listed: Effect.Success<ReturnType<typeof listR2Objects>>, made: ReadonlySet<string>, keepLatest: number): ReadonlyArray<string> =>
  listed
    .filter(({ key }) => made.has(key))
    .sort((one, other) => other.lastModifiedIso.localeCompare(one.lastModifiedIso) || other.key.localeCompare(one.key))
    .slice(keepLatest - 1)
    .map(({ key }) => key)
    .reverse();

/** Where a copy went, and how many older ones went for it. */
type Kept = { readonly prunedCount: number } & (
  | { readonly r2Key: string; readonly localPath: null }
  | { readonly r2Key: null; readonly localPath: string }
);

/** Does something with files. `what` begins the message of a failure. */
const onDisk = <A>(what: string, work: () => A): Effect.Effect<A, ControlPlaneError> =>
  Effect.try({ try: work, catch: (err) => refuse("external_error", `${what}: ${String(err)}`) });

/**
 * An empty folder to make a copy in. It is always the same one beside the database, so what is left of a copy that
 * was cut short, as by a kill, goes with the next.
 */
const emptyFolder = (dbPath: string) =>
  onDisk("Cannot make a folder for the backup", () => {
    if (dbPath === ":memory:") return mkdtempSync(join(tmpdir(), "factorify-bkp-"));
    const folder = join(dirname(dbPath), `.${basename(dbPath)}.part`);
    rmSync(folder, { recursive: true, force: true });
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    return folder;
  });

/** Makes a copy of the database in a folder of its own, and hands it on when SQLite finds it sound. */
const withSoundCopy = <A>(
  dbPath: string,
  copyTo: (copy: string) => Effect.Effect<boolean, ControlPlaneError>,
  keep: (copy: string) => Effect.Effect<A, ControlPlaneError>,
) =>
  Effect.acquireUseRelease(
    emptyFolder(dbPath),
    (folder) => {
      const copy = join(folder, nameNow());
      return Effect.flatMap(copyTo(copy), (isSound) => (isSound ? keep(copy) : refuse("db_error", "SQLite PRAGMA integrity_check failed on snapshot")));
    },
    (folder) => Effect.ignore(onDisk("Cannot remove it", () => rmSync(folder, { recursive: true, force: true }))),
  );

/** Put a copy into the local backups folder, whole or not at all, and keep only the newest there: this one, and those before it. */
const keepLocally = (copy: string, folder: string) => {
  const name = basename(copy);
  const failed = "Local backup failed";
  /** Remove these of the files that are there. */
  const clear = (choose: (files: ReadonlyArray<string>) => ReadonlyArray<string>) =>
    onDisk(failed, () => {
      const gone = choose(readdirSync(folder));
      for (const file of gone) rmSync(join(folder, file), { force: true });
      return gone.length;
    });
  return Effect.gen(function* () {
    yield* onDisk(failed, () => mkdirSync(folder, { recursive: true, mode: 0o700 }));
    // Of a copy that was cut short.
    yield* clear((files) => files.filter(isPartial));
    const copied = (partial: string) => Effect.tryPromise({ try: () => copyFile(copy, partial), catch: String });
    const { path } = yield* keepFile(folder, (partial) => Effect.as(copied(partial), { name })).pipe(
      Effect.mapError((err) => (typeof err === "string" ? refuse("external_error", `${failed}: ${err}`) : err)),
    );
    const prunedCount = yield* clear((files) => files.filter((file) => COPY.test(file) && file !== name).sort().slice(0, 1 - LOCAL_BACKUPS_KEPT));
    return { r2Key: null, localPath: path, prunedCount } satisfies Kept;
  });
};

/** Copies a database whose control plane does not answer to `backups/` beside it, and says where the copy is. */
export const copyDatabaseFile = (dbPath: string): Effect.Effect<string, ControlPlaneError> =>
  withSoundCopy(
    dbPath,
    (copy) => copyAndCheck(dbPath, copy),
    (copy) => Effect.map(keepLocally(copy, join(dirname(dbPath), "backups")), ({ localPath }) => localPath),
  );

/** Snapshot the SQLite database (one at a time), keep it in R2 or locally, prune old copies, and audit it. */
export const makeBackupRunner = (deps: {
  readonly db: SqliteDb;
  /** Where snapshots go, and how many stay there. */
  readonly r2?: { readonly config: R2S3Config; readonly keepLatest: () => number };
  /** Where snapshots are kept without R2; without either, backup fails. */
  readonly localBackupsDir?: string;
  readonly auditLog: AuditLog;
  readonly instrumentation: Instrumentation;
}) => {
  const oneAtATime = Semaphore.makeUnsafe(1);

  /** Send a copy to R2, and then delete the older ones that need not stay. */
  const sendToR2 = ({ config: cfg, keepLatest }: NonNullable<typeof deps.r2>, copy: string): Effect.Effect<Kept, ControlPlaneError> =>
    Effect.gen(function* () {
      const key = `${R2_BACKUPS_PREFIX}${basename(copy)}`;
      const sha256 = yield* sha256OfFile(copy).pipe(Effect.mapError((message) => refuse("external_error", message)));
      const bytes = yield* onDisk("Cannot read the backup", () => statSync(copy).size);
      yield* putR2File({ cfg, key, path: copy, sha256, bytes, contentType: "application/vnd.sqlite3" }).pipe(
        Effect.mapError(({ message }) => refuse("external_error", message)),
      );
      const made = yield* attempt("all", () => keysOfBackups(deps.db.orm));
      const listed = yield* listR2Objects({ cfg, prefix: R2_BACKUPS_PREFIX }).pipe(Effect.catch(() => Effect.succeed([])));
      const deleted = yield* Effect.filter(expiredCopies(listed, made, keepLatest()), (old) => Effect.isSuccess(deleteR2Object({ cfg, key: old })));
      if (deleted.length > 1) yield* Effect.logInfo(`Deleted ${deleted.length} older copies of the database in R2. How many stay is keep_latest under [backups]`);
      return { r2Key: key, localPath: null, prunedCount: deleted.length };
    });

  const make = (actor: string) =>
    Effect.gen(function* () {
      const { r2, localBackupsDir } = deps;
      const send = r2 ? (copy: string) => sendToR2(r2, copy) : localBackupsDir ? (copy: string) => keepLocally(copy, localBackupsDir) : undefined;
      if (!send) return yield* refuse("bad_request", "No backup target: configure R2 or run with a file database");
      const kept = yield* withSoundCopy(deps.db.path, (copy) => Effect.map(deps.db.vacuumBackup(copy), ({ integrityOk }) => integrityOk), send);
      const { r2Key, localPath, prunedCount } = kept;
      yield* deps.auditLog.record({
        actor,
        action: "backup.completed",
        resourceType: "backup",
        resourceId: r2Key ?? localPath,
        detail: { integrityOk: true, prunedCount },
      });
      yield* deps.instrumentation.emit({
        eventType: "backup_completed",
        actor,
        payload: { integrityOk: true, r2Key: r2Key ?? ON_THIS_DISK, prunedCount },
      });
      return { ok: true as const, integrityOk: true as const, ...kept };
    });

  return (actor: string) =>
    make(actor).pipe(
      oneAtATime.withPermitsIfAvailable(1),
      Effect.flatMap(Option.match({ onNone: () => Effect.fail(refuse("conflict", "SQLite backup already in progress")), onSome: Effect.succeed })),
    );
};

export type BackupRunner = ReturnType<typeof makeBackupRunner>;

const decodeWhere = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ r2Key: Schema.String })));

/** The newest copy of the database that was made, whoever asked for it, and where it went. One dated after `now` does not count. */
export const newestBackup = ({ instrumentation }: { readonly instrumentation: Instrumentation }, now: Date) =>
  instrumentation.listEventsKeyset({ eventTypes: ["backup_completed"], upTo: now.toISOString(), limit: 1 }).pipe(
    Effect.map(({ events: [newest] }) => {
      if (newest === undefined) return undefined;
      const r2Key = Option.getOrUndefined(decodeWhere(newest.payload_json))?.r2Key ?? ON_THIS_DISK;
      return { at: newest.occurred_at, isInR2: r2Key !== ON_THIS_DISK };
    }),
  );
export type Backup = NonNullable<Effect.Success<ReturnType<typeof newestBackup>>>;

/**
 * Copies the database to R2 as often as `[backups]` says, for as long as it runs. The wait counts from the
 * newest copy, whoever asked for it, so restarts neither put one off nor add one. When that copy is not in
 * R2, as after an import, one is due at once. It first looks a minute after the start, when all has settled.
 */
export const runDatabaseBackups = (deps: {
  readonly backup: BackupRunner;
  readonly configStore: ConfigStore;
  readonly instrumentation: Instrumentation;
  readonly r2Config?: R2S3Config | undefined;
}) =>
  Effect.suspend(() => {
    let failedAt: number | undefined;
    const look = Effect.gen(function* () {
      const { everyHours } = deps.configStore.getConfig().backups;
      if (everyHours === 0 || !deps.r2Config) return;
      const now = new Date(yield* Clock.currentTimeMillis);
      if (isRecent(failedAt, HOUR_MS, now)) return;
      const newest = yield* newestBackup(deps, now);
      if (newest?.isInR2 && isRecent(Date.parse(newest.at), everyHours * HOUR_MS, now)) return;
      yield* deps.backup("system:backup");
    });
    return look.pipe(
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          failedAt = yield* Clock.currentTimeMillis;
          yield* Effect.logWarning("Could not back up the database", Cause.pretty(cause));
        }),
      ),
      Effect.repeat(Schedule.spaced("1 minute")),
      Effect.delay("1 minute"),
    );
  });
