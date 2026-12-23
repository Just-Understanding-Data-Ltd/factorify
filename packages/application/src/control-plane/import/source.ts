/** The database of the control plane whose work is taken: a copy of it, as the file itself is never written to. */
import { chmodSync, copyFileSync, existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTableColumns, getTableName } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { Effect, type Scope } from "effect";
import { type ControlPlaneError, refuse } from "@factorify/runtime";
import { readAllColumns, runMigrations } from "../db/migrations";
import { controlPlaneSchema } from "../db/schema";
import { openSqliteDb, type SqliteDb } from "../db/sqlite";

/** Every column that this version has. */
const COLUMNS: ReadonlySet<string> = new Set(
  Object.values<SQLiteTable>(controlPlaneSchema).flatMap((table) => Object.values(getTableColumns(table)).map((column) => `${getTableName(table)}.${column.name}`)),
);
/** Columns that older versions made, and that nothing has taken out of their databases. */
const LEFT_BEHIND: ReadonlySet<string> = new Set(["annotations.criterion_overrides_json", "queues.cooldown_until", "webhook_deliveries.body_sha256"]);

/** Refuses a database that a newer version made: what this one does not know of would be lost without a word. */
export const refuseNewer = (db: SqliteDb, name: string): Effect.Effect<ReadonlySet<string>, ControlPlaneError> =>
  Effect.gen(function* () {
    const columns = yield* readAllColumns(db);
    const unknown = [...columns].filter((column) => !COLUMNS.has(column) && !LEFT_BEHIND.has(column));
    if (unknown.length > 0) return yield* refuse("bad_request", `A newer version of Factorify made ${name}: this one does not know ${unknown.slice(0, 3).join(", ")}. Update this one first.`);
    return columns;
  });

/** Refuses the database that takes the work in unless this version has started on it, which gives it what it lacks. */
export const refuseOlder = (db: SqliteDb): Effect.Effect<void, ControlPlaneError> =>
  Effect.flatMap(refuseNewer(db, db.path), (columns) => {
    const lacking = [...COLUMNS].filter((column) => !columns.has(column));
    return lacking.length === 0
      ? Effect.void
      : Effect.fail(refuse("conflict", `${db.path} is not of this version yet: it has no ${lacking.slice(0, 3).join(", ")}. Start this control plane once, stop it, and try again.`));
  });

/**
 * A copy of the database file, of this version, for as long as the scope is open. Its write-ahead log is copied
 * with it: a control plane that was killed leaves its last writes there.
 */
export const openCopyOf = (path: string): Effect.Effect<SqliteDb, ControlPlaneError, Scope.Scope> =>
  Effect.gen(function* () {
    const folder = yield* Effect.acquireRelease(
      Effect.try({ try: () => mkdtempSync(join(tmpdir(), "factorify-import-")), catch: (err) => refuse("external_error", `Could not make a folder for a copy of ${path}: ${String(err)}`) }),
      (made) => Effect.sync(() => rmSync(made, { recursive: true, force: true })),
    );
    const copy = join(folder, "other.db");
    yield* Effect.try({
      try: () => {
        // Its log stands beside the file itself, not beside a link to it.
        const file = realpathSync(path);
        for (const ending of ["", "-wal", "-journal"]) {
          if (ending !== "" && !existsSync(`${file}${ending}`)) continue;
          copyFileSync(`${file}${ending}`, `${copy}${ending}`);
          chmodSync(`${copy}${ending}`, 0o600);
        }
      },
      catch: (err) => refuse("external_error", `Could not copy ${path}: ${String(err)}`),
    });
    const unreadable = ({ message }: ControlPlaneError) => refuse("bad_request", `${path} cannot be read: ${message}`);
    const db = yield* Effect.acquireRelease(openSqliteDb(copy).pipe(Effect.mapError(unreadable)), (opened) => opened.close());
    if (!(yield* db.isSound().pipe(Effect.mapError(unreadable)))) return yield* refuse("bad_request", `${path} is damaged. Copy it again, with the control plane that uses it stopped.`);
    const columns = yield* readAllColumns(db);
    if (!columns.has("factory_runs.id") || !columns.has("factories.id")) return yield* refuse("bad_request", `${path} is not the database of a control plane.`);
    yield* runMigrations(db);
    yield* refuseNewer(db, path);
    return db;
  });
