import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cause, Clock, type Duration, Effect, Schedule } from "effect";
import { deleteR2Object, listR2Objects, selectExpiredSqliteBackups } from "@factorify/factory-runs";
import { type R2S3Config, uploadFileToR2S3 } from "./adapters";
import type { ConfigStore } from "./config-store";
import type { EnterpriseRepo } from "./db/enterprise-repo";
import type { Instrumentation } from "./instrumentation";
import type { SqliteDb } from "./db/sqlite";
import { ControlPlaneError } from "./schemas";

/** Where copies of the database are in the bucket. */
const R2_BACKUPS_PREFIX = "backups/sqlite/";

/** A backup that failed is tried again after this long, or sooner when backups are more frequent. */
const RETRY_FAILED_AFTER_MS = 3_600_000;

/** Local snapshots kept when R2 is not configured. */
const LOCAL_BACKUPS_KEPT = 24;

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
    catch: (err) => new ControlPlaneError({ code: "external_error", message: `Local backup failed: ${String(err)}` }),
  });

interface BackupResult {
  readonly ok: true;
  readonly integrityOk: true;
  readonly r2Key: string | null;
  readonly localPath: string | null;
  readonly prunedCount: number;
}

/** Snapshot the SQLite database (one at a time), keep it in R2 or locally, prune old copies, and audit it. */
export type BackupRunner = (actor: string) => Effect.Effect<BackupResult, ControlPlaneError>;

export const makeBackupRunner = (deps: {
  readonly db: SqliteDb;
  /** `[backups]` says how many copies stay in R2. */
  readonly configStore: ConfigStore;
  readonly r2Config?: R2S3Config;
  /** Where snapshots are kept when R2 is not configured; without either, backup fails. */
  readonly localBackupsDir?: string;
  readonly enterpriseRepo: EnterpriseRepo;
  readonly instrumentation: Instrumentation;
}): BackupRunner => {
  let inFlight = false;

  return (actor) =>
    Effect.gen(function* () {
      if (inFlight) {
        return yield* new ControlPlaneError({
          code: "conflict",
          message: "SQLite backup already in progress",
        });
      }
      if (!deps.r2Config && !deps.localBackupsDir) {
        return yield* new ControlPlaneError({
          code: "bad_request",
          message: "No backup target: configure R2 or run with a file database",
        });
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
          new ControlPlaneError({ code: "external_error", message: `Cannot create a backup temp folder: ${String(err)}` }),
      });
      inFlight = true;
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const tmpSnap = join(tmpDir, `factorify-${stamp}-${randomUUID().slice(0, 6)}.db`);

      return yield* Effect.gen(function* () {
        const backup = yield* deps.db.vacuumBackup(tmpSnap);
        if (!backup.integrityOk) {
          return yield* new ControlPlaneError({
            code: "db_error",
            message: "SQLite PRAGMA integrity_check failed on snapshot",
          });
        }
        let r2Key: string | null = null;
        let localPath: string | null = null;
        let prunedCount = 0;
        if (!deps.r2Config && deps.localBackupsDir) {
          const kept = yield* keepLocalSnapshot(tmpSnap, deps.localBackupsDir, `factorify-${stamp}.db`);
          localPath = kept.path;
          prunedCount = kept.pruned;
        }
        if (deps.r2Config) {
          const up = yield* uploadFileToR2S3({
            cfg: deps.r2Config,
            localPath: tmpSnap,
            key: `${R2_BACKUPS_PREFIX}factorify-${stamp}.db`,
            contentType: "application/vnd.sqlite3",
          });
          r2Key = up.key;
          const listed = yield* listR2Objects({ cfg: deps.r2Config, prefix: R2_BACKUPS_PREFIX }).pipe(
            Effect.catch(() => Effect.succeed([])),
          );
          const { keepHourly, keepDaily } = deps.configStore.getConfig().backups;
          const expired = selectExpiredSqliteBackups(listed, { hourly: keepHourly, daily: keepDaily });
          for (const key of expired) {
            yield* deleteR2Object({ cfg: deps.r2Config, key }).pipe(Effect.ignore);
            prunedCount += 1;
          }
        }
        yield* deps.enterpriseRepo.recordAudit({
          actor,
          action: "backup.completed",
          resourceType: "backup",
          resourceId: r2Key ?? localPath ?? "local",
          detail: { integrityOk: true, prunedCount },
        });
        yield* deps.instrumentation.emit({
          eventType: "backup_completed",
          actor,
          payload: { integrityOk: true, r2Key: r2Key ?? "local", prunedCount },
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

/**
 * Back the database up to R2 as often as `[backups]` says, for as long as it runs. The wait counts from
 * the last copy that reached R2, whoever asked for it, so restarts neither put a backup off nor add one.
 * It first looks a minute after the start, when the control plane has settled.
 */
export const runDatabaseBackups = (
  deps: {
    readonly backup: BackupRunner;
    readonly configStore: ConfigStore;
    readonly enterpriseRepo: EnterpriseRepo;
    readonly r2Config?: R2S3Config;
  },
  checkEvery: Duration.Input = "1 minute",
) =>
  Effect.suspend(() => {
    let failedAt = Number.NEGATIVE_INFINITY;
    return Effect.gen(function* () {
      const waitMs = deps.configStore.getConfig().backups.everyMinutes * 60_000;
      if (waitMs === 0 || !deps.r2Config) return;
      const now = yield* Clock.currentTimeMillis;
      if (now - failedAt < Math.min(waitMs, RETRY_FAILED_AFTER_MS)) return;
      const last = yield* deps.enterpriseRepo.lastBackupUnder(R2_BACKUPS_PREFIX, new Date(now));
      if (last !== null && now - last.getTime() < waitMs) return;
      yield* deps.backup("system:backup");
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          failedAt = yield* Clock.currentTimeMillis;
          yield* Effect.logWarning("Could not back up the database", Cause.pretty(cause));
        }),
      ),
      Effect.repeat(Schedule.spaced(checkEvery)),
      Effect.delay(checkEvery),
    );
  });
