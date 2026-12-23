import { existsSync, mkdirSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { drizzle, type NodeSQLiteDatabase } from "drizzle-orm/node-sqlite";
import { Effect, Schema } from "effect";
import { describeSqliteFailure } from "@factorify/runtime";
import { ControlPlaneError } from "../schemas";
import { SCHEMA_VERSION } from "./migrations";

export interface SqliteDb {
  readonly path: string;
  readonly raw: DatabaseSync;
  /** The same connection through Drizzle, for domain services that own control-plane tables. */
  readonly orm: NodeSQLiteDatabase;
  readonly exec: (sql: string) => Effect.Effect<void, ControlPlaneError>;
  readonly run: (
    sql: string,
    params?: ReadonlyArray<SQLInputValue>,
  ) => Effect.Effect<{ readonly changes: number }, ControlPlaneError>;
  /** The first row, decoded with `row`: only the columns it names come back. */
  readonly get: <A>(
    row: Schema.Decoder<A>,
    sql: string,
    params?: ReadonlyArray<SQLInputValue>,
  ) => Effect.Effect<A | undefined, ControlPlaneError>;
  readonly all: <A>(
    row: Schema.Decoder<A>,
    sql: string,
    params?: ReadonlyArray<SQLInputValue>,
  ) => Effect.Effect<ReadonlyArray<A>, ControlPlaneError>;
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

const toDbError = (op: string, err: Error | string): ControlPlaneError =>
  new ControlPlaneError(describeSqliteFailure(op, err));

export const openSqliteDb = (dbPath: string): Effect.Effect<SqliteDb, ControlPlaneError> =>
  Effect.try({
    try: () => {
      if (dbPath !== ":memory:") {
        mkdirSync(dirname(dbPath), { recursive: true });
      }
      const raw = new DatabaseSync(dbPath);
      // Asked before anything is written, so that a file this program is too old for stays as it is.
      const version = Number(raw.prepare("PRAGMA user_version").get()?.["user_version"]);
      if (version > SCHEMA_VERSION) {
        raw.close();
        return new ControlPlaneError({
          code: "db_error",
          message: `The database has tables of version ${version}, and this program knows them up to version ${SCHEMA_VERSION}: a newer Factorify wrote it. Start the newer one, or restore a backup from before the update`,
        });
      }
      raw.exec("PRAGMA journal_mode = WAL;");
      // An answer says that something is stored, so a power cut must not take it back (INV-DUR-034). In WAL mode only
      // FULL writes each commit to the disk, and on macOS only fullfsync gets it past the drive's own cache.
      raw.exec("PRAGMA synchronous = FULL;");
      raw.exec("PRAGMA fullfsync = ON;");
      raw.exec("PRAGMA busy_timeout = 5000;");
      raw.exec("PRAGMA foreign_keys = ON;");

      const db: SqliteDb = {
        path: dbPath,
        raw,
        orm: drizzle({ client: raw }),
        exec: (sql) =>
          Effect.try({
            try: () => {
              raw.exec(sql);
            },
            catch: (err) => toDbError("exec", err instanceof Error ? err : String(err)),
          }),
        run: (sql, params = []) =>
          Effect.try({
            try: () => {
              const info = raw.prepare(sql).run(...params);
              return { changes: Number(info.changes) };
            },
            catch: (err) => toDbError("run", err instanceof Error ? err : String(err)),
          }),
        get: (row, sql, params = []) =>
          Effect.try({
            try: () => {
              const found = raw.prepare(sql).get(...params);
              return found === undefined ? undefined : Schema.decodeUnknownSync(row)(found);
            },
            catch: (err) => toDbError("get", err instanceof Error ? err : String(err)),
          }),
        all: (row, sql, params = []) =>
          Effect.try({
            try: () => Schema.decodeUnknownSync(Schema.Array(row))(raw.prepare(sql).all(...params)),
            catch: (err) => toDbError("all", err instanceof Error ? err : String(err)),
          }),
        withImmediateTx: <A>(body: () => A) =>
          Effect.suspend(() => {
            let begun = false;
            try {
              raw.exec("BEGIN IMMEDIATE");
              begun = true;
              const result = body();
              raw.exec("COMMIT");
              begun = false;
              return Effect.succeed(result);
            } catch (err) {
              if (begun) {
                try {
                  raw.exec("ROLLBACK");
                } catch {
                  // Already rolled back by SQLite
                }
              }
              return Effect.fail(toDbError("tx", err instanceof Error ? err : String(err)));
            }
          }),
        vacuumBackup: (destPath: string) =>
          Effect.try({
            try: () => {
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
            },
            catch: (err) => toDbError("vacuumBackup", err instanceof Error ? err : String(err)),
          }),
        isSound: () =>
          Effect.try({
            try: () => raw.prepare("PRAGMA integrity_check").get()?.["integrity_check"] === "ok",
            catch: (err) => toDbError("integrity_check", err instanceof Error ? err : String(err)),
          }),
        takeAlone: () =>
          Effect.try({
            // Whoever has it open may keep it so for days, so there is nothing to wait for.
            try: () => raw.exec("PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE; BEGIN IMMEDIATE; COMMIT;"),
            catch: (err) =>
              err instanceof Error && "errcode" in err && err.errcode === SQLITE_BUSY
                ? new ControlPlaneError({ code: "conflict", message: `Another program has ${dbPath} open` })
                : toDbError("takeAlone", err instanceof Error ? err : String(err)),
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

      return db;
    },
    catch: (err) => toDbError("open", err instanceof Error ? err : String(err)),
  }).pipe(Effect.flatMap((opened) => (opened instanceof ControlPlaneError ? Effect.fail(opened) : Effect.succeed(opened))));
