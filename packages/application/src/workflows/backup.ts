import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cause, Clock, type Duration, Effect, Option, Schedule, Schema } from "effect";
import type { AuditLog } from "@domains/audit";
import { deleteR2Object, listR2Objects, putR2File, type R2S3Config, sha256OfFile } from "@domains/factory-runs";
import type { Instrumentation } from "../platform/instrumentation";
import type { SqliteDb } from "../platform/db/sqlite";
import type { ControlPlaneDeps } from "../platform/use-case";
import { type ControlPlaneError, isRecent, refuse } from "@factorify/runtime";

/** Where copies of the database are in the bucket. */
const R2_BACKUPS_PREFIX = "backups/sqlite/";

/** What the event of a copy says in place of its key in R2 when it is on this disk. */
const ON_THIS_DISK = "local";

/** A backup that failed is tried again after an hour, however rare backups are. */
const HOUR_MS = 3_600_000;

/** Local snapshots kept when R2 is not configured. */
const LOCAL_BACKUPS_KEPT = 24;

/** The copies that may go, oldest first: all but the `keepLatest` newest. The bucket holds finished files too, and none of those is ever among them. */
const expiredCopies = (listed: Effect.Success<ReturnType<typeof listR2Objects>>, keepLatest: number): ReadonlyArray<string> =>
  listed
    .filter(({ key }) => key.startsWith(R2_BACKUPS_PREFIX) && key.endsWith(".db"))
    .sort((one, other) => other.lastModifiedIso.localeCompare(one.lastModifiedIso) || other.key.localeCompare(one.key))
    .slice(keepLatest)
    .map(({ key }) => key)
    .reverse();

/** Copy a snapshot into the local backups folder and keep only the newest ones (names sort by time). */
const keepLocalSnapshot = (snapshot: string, backupsDir: string, name: string): Effect.Effect<{ readonly path: string; readonly pruned: number }, ControlPlaneError> =>
  Effect.try({
    try: () => {
      mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
      const target = join(backupsDir, name);
      copyFileSync(snapshot, target);
      const old = readdirSync(backupsDir)
        .filter((f) => f.startsWith("factorify-") && f.endsWith(".db"))
        .sort()
        .slice(0, -LOCAL_BACKUPS_KEPT);
      for (const f of old) rmSync(join(backupsDir, f), { force: true });
      return { path: target, pruned: old.length };
    },
    catch: (err) => refuse("external_error", `Local backup failed: ${String(err)}`),
  });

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
  let inFlight = false;

  return (actor: string) =>
    Effect.gen(function* () {
      if (inFlight) {
        return yield* refuse("conflict", "SQLite backup already in progress");
      }
      if (!deps.r2 && !deps.localBackupsDir) {
        return yield* refuse("bad_request", "No backup target: configure R2 or run with a file database");
      }
      // A throw here (tmp disk full, EACCES) must be a typed failure, not a defect that
      // stops the backups that follow, and must not leave inFlight set.
      const tmpDir = yield* Effect.try({
        try: () => {
          const dir = mkdtempSync(join(tmpdir(), "factorify-bkp-"));
          chmodSync(dir, 0o700);
          return dir;
        },
        catch: (err) =>
          refuse("external_error", `Cannot create a backup temp folder: ${String(err)}`),
      });
      inFlight = true;
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const tmpSnap = join(tmpDir, `factorify-${stamp}-${randomUUID().slice(0, 6)}.db`);

      return yield* Effect.gen(function* () {
        const backup = yield* deps.db.vacuumBackup(tmpSnap);
        if (!backup.integrityOk) {
          return yield* refuse("db_error", "SQLite PRAGMA integrity_check failed on snapshot");
        }
        let r2Key: string | null = null;
        let localPath: string | null = null;
        let prunedCount = 0;
        if (!deps.r2 && deps.localBackupsDir) {
          const kept = yield* keepLocalSnapshot(tmpSnap, deps.localBackupsDir, `factorify-${stamp}.db`);
          localPath = kept.path;
          prunedCount = kept.pruned;
        }
        if (deps.r2) {
          const cfg = deps.r2.config;
          const failed = (message: string) => refuse("external_error", message);
          const key = `${R2_BACKUPS_PREFIX}factorify-${stamp}.db`;
          const sha256 = yield* sha256OfFile(tmpSnap).pipe(Effect.mapError(failed));
          const bytes = yield* Effect.try({ try: () => statSync(tmpSnap).size, catch: (err) => failed(String(err)) });
          yield* putR2File({ cfg, key, path: tmpSnap, sha256, bytes, contentType: "application/vnd.sqlite3" }).pipe(
            Effect.mapError(({ message }) => failed(message)),
          );
          r2Key = key;
          const listed = yield* listR2Objects({ cfg, prefix: R2_BACKUPS_PREFIX }).pipe(Effect.catch(() => Effect.succeed([])));
          for (const old of expiredCopies(listed, deps.r2.keepLatest())) {
            const deleted = yield* deleteR2Object({ cfg, key: old }).pipe(Effect.isSuccess);
            if (deleted) prunedCount += 1;
          }
        }
        yield* deps.auditLog.record({
          actor,
          action: "backup.completed",
          resourceType: "backup",
          resourceId: r2Key ?? localPath ?? "local",
          detail: { integrityOk: true, prunedCount },
        });
        yield* deps.instrumentation.emit({
          eventType: "backup_completed",
          actor,
          payload: { integrityOk: true, r2Key: r2Key ?? ON_THIS_DISK, prunedCount },
        });
        return { ok: true as const, integrityOk: true as const, r2Key, localPath, prunedCount };
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            inFlight = false;
            rmSync(tmpDir, { recursive: true, force: true });
          }),
        ),
      );
    });
};

export type BackupRunner = ReturnType<typeof makeBackupRunner>;

const decodeWhere = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ r2Key: Schema.String })));

/** The newest copy of the database that was made, whoever asked for it, and where it went. One dated after `now` does not count. */
export const newestBackup = ({ instrumentation }: Pick<ControlPlaneDeps, "instrumentation">, now: Date) =>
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
export const runDatabaseBackups = (
  deps: Pick<ControlPlaneDeps, "backup" | "configStore" | "instrumentation" | "r2Config">,
  lookEvery: Duration.Input = "1 minute",
) =>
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
      Effect.repeat(Schedule.spaced(lookEvery)),
      Effect.delay(lookEvery),
    );
  });
