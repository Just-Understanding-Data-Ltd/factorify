import type { NodeSQLiteRunResult } from "drizzle-orm/node-sqlite";
import type { SQLiteAsyncDatabase } from "drizzle-orm/sqlite-core";
import { Effect } from "effect";

/**
 * The control plane's node:sqlite database through Drizzle (drizzle-orm/node-sqlite), or a
 * transaction on it. Every query runs synchronously, so one `transaction(..., { behavior:
 * "immediate" })` body is one BEGIN IMMEDIATE unit of work, as the control plane has always had.
 */
export type ControlPlaneSqlite = SQLiteAsyncDatabase<"sync", NodeSQLiteRunResult>;

/** SQLITE_CONSTRAINT_PRIMARYKEY and SQLITE_CONSTRAINT_UNIQUE: the row already exists. */
const DUPLICATE_ROW_ERRCODES = new Set([1555, 2067]);

export interface SqliteFailure {
  readonly code: "conflict" | "db_error";
  readonly message: string;
}

/**
 * Classify a failed control-plane SQLite operation. Drizzle wraps the driver's error in a
 * DrizzleQueryError whose cause is the SQLite error, so the cause is read when there is one.
 */
export const describeSqliteFailure = (op: string, err: Error | string): SqliteFailure => {
  const failure = err instanceof Error && err.cause instanceof Error ? err.cause : err;
  const errcode = failure instanceof Error && "errcode" in failure ? failure.errcode : undefined;
  if (typeof errcode === "number" && DUPLICATE_ROW_ERRCODES.has(errcode)) {
    const column = failure instanceof Error ? failure.message.replace(/^UNIQUE constraint failed:\s*/, "") : "";
    return { code: "conflict", message: `Already exists (${column})` };
  }
  return {
    code: "db_error",
    message: `SQLite ${op} failed: ${failure instanceof Error ? failure.message : failure}`,
  };
};

/** Runs database work, turning what SQLite throws into the domain's own error. `op` names the work in the message. */
export const sqliteAttempt =
  <E>(toError: (failure: SqliteFailure) => E) =>
  <A>(op: string, body: () => A): Effect.Effect<A, E> =>
    Effect.try({ try: body, catch: (err) => toError(describeSqliteFailure(op, err instanceof Error ? err : String(err))) });

/** Encrypts secrets at rest. The control plane's AES-256-GCM cipher is the one in use. */
export interface SecretsCipher {
  readonly encrypt: (plaintext: string) => string;
  readonly decrypt: (ciphertext: string) => string | null;
  readonly maskKey: (plaintext: string) => string;
}
