import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { deleteR2Object, listR2Objects, putR2File, type R2S3Config, sha256OfFile } from "@domains/factory-runs";
import { selectExpiredSqliteBackups } from "./backup-retention";
import type { EnterpriseRepo } from "./db/enterprise-repo";
import type { Instrumentation } from "./instrumentation";
import type { SqliteDb } from "./db/sqlite";
import { ControlPlaneError } from "./schemas";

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
      // escapes the hourly timer, and must not leave inFlight set.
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
          const cfg = deps.r2Config;
          const failed = (message: string) => new ControlPlaneError({ code: "external_error", message });
          const key = `backups/sqlite/factorify-${stamp}.db`;
          const sha256 = yield* sha256OfFile(tmpSnap).pipe(Effect.mapError(failed));
          const bytes = yield* Effect.try({ try: () => statSync(tmpSnap).size, catch: (err) => failed(String(err)) });
          yield* putR2File({ cfg, key, path: tmpSnap, sha256, bytes, contentType: "application/vnd.sqlite3" }).pipe(
            Effect.mapError(({ message }) => failed(message)),
          );
          r2Key = key;
          const listed = yield* listR2Objects({ cfg, prefix: "backups/sqlite/" }).pipe(Effect.catch(() => Effect.succeed([])));
          for (const old of selectExpiredSqliteBackups(listed)) {
            const deleted = yield* deleteR2Object({ cfg, key: old }).pipe(Effect.isSuccess);
            if (deleted) prunedCount += 1;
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
