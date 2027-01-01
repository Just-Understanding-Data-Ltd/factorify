import { existsSync, mkdirSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { drizzle, type NodeSQLiteDatabase } from "drizzle-orm/node-sqlite";
import { Effect } from "effect";
import { attempt, ControlPlaneError, describeSqliteFailure, refuse } from "@factorify/runtime";
import { SCHEMA_VERSION } from "./schema-version";

export interface SqliteDb {
  readonly path: string;
  readonly raw: DatabaseSync;
  /** The same connection through Drizzle, for domain services that own control-plane tables. */
  readonly orm: NodeSQLiteDatabase;
  /** Copies the database to a file, and says whether SQLite finds that sound. Other work goes on meanwhile. */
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

/**
 * Copies the database `from`, unless that is null, to the file `to`, and then says whether SQLite finds `to` sound. It
 * is text, as the built control plane is one file and has none beside it to start a thread from.
 */
const COPY_AND_CHECK = `
  const { parentPort, workerData } = require("node:worker_threads");
  const { DatabaseSync } = require("node:sqlite");
  const reading = (path, read) => {
    const db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
    try { return read(db); } finally { db.close(); }
  };
  const { from, to } = workerData;
  if (from !== null) reading(from, (db) => db.prepare("VACUUM INTO ?").run(to));
  parentPort.postMessage(reading(to, (db) => db.prepare("PRAGMA integrity_check").get().integrity_check === "ok"));
`;

/**
 * Does that in a thread of its own. For gigabytes it takes from seconds to minutes, and SQLite holds up the thread that
 * asks: no worker could renew its lease, and all would lose what they are doing. `from` may be in use.
 */
export const copyAndCheck = (from: string | null, to: string): Effect.Effect<boolean, ControlPlaneError> =>
  Effect.callback((resume) => {
    const thread = new Worker(COPY_AND_CHECK, { eval: true, workerData: { from, to } });
    thread.once("message", (isSound) => resume(Effect.succeed(isSound === true)));
    thread.once("error", (err) => resume(Effect.fail(describeSqliteFailure("backup", err instanceof Error ? err : String(err)))));
    return Effect.promise(() => thread.terminate());
  });

/** The SCHEMA_VERSION of the program that last changed the tables; 0 for one from before there was that. */
const tablesIn = (db: DatabaseSync): number => Number(db.prepare("PRAGMA user_version").get()?.["user_version"]);

/** The same of a file, which stays as it is and may be in use. Undefined when it cannot be read. */
export const tablesOf = (path: string): Effect.Effect<number | undefined> =>
  attempt("open", () => {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      return tablesIn(db);
    } finally {
      db.close();
    }
  }).pipe(Effect.orElseSucceed(() => undefined));

export const openSqliteDb = (dbPath: string): Effect.Effect<SqliteDb, ControlPlaneError> =>
  attempt("open", (): SqliteDb | ControlPlaneError => {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    const raw = new DatabaseSync(dbPath);
    // Asked before anything is written, so that a file this program is too old for stays as it is.
    const version = tablesIn(raw);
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

    /** Whether every other connection is kept out, also one of this program. */
    let isAlone = false;

    return {
      path: dbPath,
      raw,
      orm: drizzle({ client: raw }),
      vacuumBackup: (destPath) =>
        Effect.gen(function* () {
          const onlyHere = isAlone || dbPath === ":memory:";
          yield* attempt("backup", () => {
            mkdirSync(dirname(destPath), { recursive: true });
            if (existsSync(destPath)) {
              unlinkSync(destPath);
            }
            if (onlyHere) raw.prepare("VACUUM INTO ?").run(destPath);
          });
          return { destPath, integrityOk: yield* copyAndCheck(onlyHere ? null : dbPath, destPath) };
        }),
      isSound: () => attempt("integrity_check", () => raw.prepare("PRAGMA integrity_check").get()?.["integrity_check"] === "ok"),
      takeAlone: () =>
        Effect.try({
          // Whoever has it open may keep it so for days, so there is nothing to wait for.
          try: () => {
            raw.exec("PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE; BEGIN IMMEDIATE; COMMIT;");
            isAlone = true;
          },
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
