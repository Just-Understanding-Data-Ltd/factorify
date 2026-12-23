import { existsSync, mkdirSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { drizzle, type NodeSQLiteDatabase } from "drizzle-orm/node-sqlite";
import { Effect } from "effect";
import { attempt, ControlPlaneError, describeSqliteFailure, refuse } from "@factorify/runtime";
import { SCHEMA_VERSION } from "./migrations";

export interface SqliteDb {
  readonly path: string;
  readonly raw: DatabaseSync;
  /** The same connection through Drizzle, for domain services that own control-plane tables. */
  readonly orm: NodeSQLiteDatabase;
  readonly withImmediateTx: <A>(body: () => A) => Effect.Effect<A, ControlPlaneError>;
  readonly vacuumBackup: (
    destPath: string,
  ) => Effect.Effect<{ readonly destPath: string; readonly integrityOk: boolean }, ControlPlaneError>;
  /** Whether SQLite finds no damage anywhere in the file. */
  readonly isSound: () => Effect.Effect<boolean, ControlPlaneError>;
  /** Keeps every other program out until this is closed. A conflict when one has the database open, busy or not. */
  readonly takeAlone: () => Effect.Effect<void, ControlPlaneError>;
  readonly close: () => Effect.Effect<void>;
}

const SQLITE_BUSY = 5;

export const openSqliteDb = (dbPath: string): Effect.Effect<SqliteDb, ControlPlaneError> =>
  attempt("open", (): SqliteDb | ControlPlaneError => {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    const raw = new DatabaseSync(dbPath);
    // Asked before anything is written, so that a file this program is too old for stays as it is.
    const version = Number(raw.prepare("PRAGMA user_version").get()?.["user_version"]);
    if (version > SCHEMA_VERSION) {
      raw.close();
      return refuse(
        "db_error",
        `The database has tables of version ${version}, and this program knows them up to version ${SCHEMA_VERSION}: a newer Factorify wrote it. Start the newer one, or restore a backup from before the update`,
      );
    }
    raw.exec("PRAGMA journal_mode = WAL;");
    // An answer says that something is stored, so a power cut must not take it back (INV-DUR-034). In WAL mode only
    // FULL writes each commit to the disk, and on macOS only fullfsync gets it past the drive's own cache.
    raw.exec("PRAGMA synchronous = FULL;");
    raw.exec("PRAGMA fullfsync = ON;");
    raw.exec("PRAGMA busy_timeout = 5000;");
    raw.exec("PRAGMA foreign_keys = ON;");

    return {
      path: dbPath,
      raw,
      orm: drizzle({ client: raw }),
      withImmediateTx: (body) =>
        attempt("tx", () => {
          raw.exec("BEGIN IMMEDIATE");
          try {
            const result = body();
            raw.exec("COMMIT");
            return result;
          } finally {
            // SQLite ends the transaction itself after some failures, such as a full disk.
            if (raw.isTransaction) raw.exec("ROLLBACK");
          }
        }),
      vacuumBackup: (destPath) =>
        attempt("vacuumBackup", () => {
          mkdirSync(dirname(destPath), { recursive: true });
          if (existsSync(destPath)) {
            unlinkSync(destPath);
          }
          raw.prepare("VACUUM INTO ?").run(destPath);
          const checkDb = new DatabaseSync(destPath, { readOnly: true });
          try {
            return { destPath, integrityOk: checkDb.prepare("PRAGMA integrity_check").get()?.["integrity_check"] === "ok" };
          } finally {
            checkDb.close();
          }
        }),
      isSound: () => attempt("integrity_check", () => raw.prepare("PRAGMA integrity_check").get()?.["integrity_check"] === "ok"),
      takeAlone: () =>
        Effect.try({
          // Whoever has it open may keep it so for days, so there is nothing to wait for.
          try: () => raw.exec("PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE; BEGIN IMMEDIATE; COMMIT;"),
          catch: (err) =>
            err instanceof Error && "errcode" in err && err.errcode === SQLITE_BUSY
              ? refuse("conflict", `Another program has ${dbPath} open`)
              : describeSqliteFailure("takeAlone", err instanceof Error ? err : String(err)),
        }),
      close: () =>
        Effect.sync(() => {
          try {
            raw.exec("PRAGMA wal_checkpoint(TRUNCATE);");
          } catch {
            // Ignore checkpoint errors on read-only or in-memory DBs
          }
          raw.close();
        }),
    };
  }).pipe(Effect.flatMap((opened) => (opened instanceof ControlPlaneError ? Effect.fail(opened) : Effect.succeed(opened))));
