import type { SQL } from "drizzle-orm";
import type { NodeSQLiteRunResult } from "drizzle-orm/node-sqlite";
import type { SQLiteAsyncDatabase } from "drizzle-orm/sqlite-core";
import { Data, Effect, Option, Schema } from "effect";

/**
 * The control plane's node:sqlite database through Drizzle (drizzle-orm/node-sqlite), or a
 * transaction on it. Every query runs synchronously, so one `transaction(..., { behavior:
 * "immediate" })` body is one BEGIN IMMEDIATE unit of work, as the control plane has always had.
 */
export type ControlPlaneSqlite = SQLiteAsyncDatabase<"sync", NodeSQLiteRunResult>;

/** What an operation of the control plane fails with. A route turns the code into a status, and the message is for a person. */
export class ControlPlaneError extends Data.TaggedError("ControlPlaneError")<{
  readonly code:
    | "bad_request"
    | "not_found"
    | "conflict"
    | "unauthorized"
    /** A budget is used up, so that nothing more may be started until it is raised or its period ends. */
    | "budget_exceeded"
    | "payload_too_large"
    | "db_error"
    | "external_error";
  readonly message: string;
  /** What a program can read of it besides the message, such as how much was spent of which cap. */
  readonly details?: Schema.JsonObject | undefined;
}> {}

/** A failure to yield, to give `Effect.fail`, or to return from a transaction. */
export const refuse = (code: ControlPlaneError["code"], message: string, details?: Schema.JsonObject): ControlPlaneError =>
  new ControlPlaneError({ code, message, ...(details === undefined ? {} : { details }) });

/** SQLITE_CONSTRAINT_PRIMARYKEY and SQLITE_CONSTRAINT_UNIQUE: the row already exists. */
const DUPLICATE_ROW_ERRCODES = new Set([1555, 2067]);

/**
 * What a failed operation on the database fails with. Drizzle wraps the driver's error in a
 * DrizzleQueryError whose cause is the SQLite error, so the cause is read when there is one.
 */
export const describeSqliteFailure = (op: string, err: Error | string): ControlPlaneError => {
  const failure = err instanceof Error && err.cause instanceof Error ? err.cause : err;
  const errcode = failure instanceof Error && "errcode" in failure ? failure.errcode : undefined;
  if (typeof errcode === "number" && DUPLICATE_ROW_ERRCODES.has(errcode)) {
    const column = failure instanceof Error ? failure.message.replace(/^UNIQUE constraint failed:\s*/, "") : "";
    return refuse("conflict", `Already exists (${column})`);
  }
  return refuse("db_error", `SQLite ${op} failed: ${failure instanceof Error ? failure.message : failure}`);
};

/** Runs database work. `op` names it in the message of a failure. */
export const attempt = <A>(op: string, body: () => A): Effect.Effect<A, ControlPlaneError> =>
  Effect.try({ try: body, catch: (err) => describeSqliteFailure(op, err instanceof Error ? err : String(err)) });

/**
 * Runs `body` in a transaction. A refusal that it returns is what this fails with, but what it wrote before stays
 * written; only what the database throws undoes it. "deferred" is for reading: it does not wait for whoever writes.
 */
export const inTransaction = <A>(
  db: ControlPlaneSqlite,
  body: (tx: ControlPlaneSqlite) => A | ControlPlaneError,
  behavior: "immediate" | "deferred" = "immediate",
): Effect.Effect<A, ControlPlaneError> =>
  attempt("tx", () => {
    db.run(`begin ${behavior}`);
    try {
      const answer = body(db);
      db.run("commit");
      return { answer };
    } catch (err) {
      try {
        db.run("rollback");
      } catch {
        // SQLite has ended the transaction itself, as on a full disk. Drizzle's `transaction` would report this, and not why.
      }
      throw err;
    }
  }).pipe(
    Effect.flatMap(({ answer }) => (answer instanceof ControlPlaneError ? Effect.fail(answer) : Effect.succeed(answer))),
  );

const decodeCountRows = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ n: Schema.Number })));

/** The number that a `SELECT COUNT(*) AS n` answers with. */
export const countOf = (db: ControlPlaneSqlite, query: SQL): number => decodeCountRows(db.all(query))[0]?.n ?? 0;

export const DAY_MS = 86_400_000;

/** When the UTC day of `now` began, as every daily limit counts it. */
export const utcDayStart = (now: Date): string => `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;

/** Whether it is less than `forMs` since `at`. A time yet to come does not count: the clock was wrong and has been put right. */
export const isRecent = (at: number | undefined, forMs: number, now: Date): boolean => at !== undefined && at <= now.getTime() && now.getTime() < at + forMs;

/** The middle value, or the mean of the two in the middle. 0 for none. */
export const median = (values: ReadonlyArray<number>): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (index: number) => sorted[index] ?? 0;
  const half = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? at(half) : (at(half - 1) + at(half)) / 2;
};

/** To three decimals, as rates and draws are shown. */
export const round3 = (value: number): number => Math.round(value * 1000) / 1000;

/** A new row id, such as `sig_1b9d6bcd-bbf`. */
export const newId = (prefix: string, length = 12): string => `${prefix}_${crypto.randomUUID().slice(0, length)}`;

/** A new row id without a dash, as the tables that use it have always had: `act_1b9d6bcdbbfd`. */
export const newHexId = (prefix: string, length = 12): string => `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, length)}`;

/** Decoders of JSON text columns: none for text that is missing, broken or of another shape. */
export const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));
export const decodeStrings = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)));

export const isJsonObject = Schema.is(Schema.JsonObject);
const decodeJsonObject = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject));

/** A list of texts stored as JSON, such as what a worker offers; anything else reads as []. */
export const parseStrings = (raw: string | null | undefined): ReadonlyArray<string> => Option.getOrElse(decodeStrings(raw), () => []);

/** A JSON object stored as text, such as an arm's config or a payload; anything else reads as {}. */
export const parseJsonObject = (raw: string | null | undefined): Schema.JsonObject => Option.getOrElse(decodeJsonObject(raw), () => ({}));

/** Encrypts secrets at rest. The control plane's AES-256-GCM cipher is the one in use. */
export interface SecretsCipher {
  readonly encrypt: (plaintext: string) => string;
  readonly decrypt: (ciphertext: string) => string | null;
  readonly maskKey: (plaintext: string) => string;
}
