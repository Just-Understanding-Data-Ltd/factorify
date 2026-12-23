import { Effect, Schema } from "effect";
import { expect, it } from "vitest";
import { openTestDb } from "../use-cases/testing";
import { AuditLogRow, BanditArmRow, FactoryRow, QueueRow, RubricRow, RunRow } from "./rows";

const TABLES = {
  audit_log: AuditLogRow,
  bandit_arms: BanditArmRow,
  factories: FactoryRow,
  factory_runs: RunRow,
  queues: QueueRow,
  rubrics: RubricRow,
};
/** Columns the database keeps for its old rows and nothing reads: a row's schema leaves them out. */
const UNREAD = ["factories.payload_schema_json", "queues.priority_policy"];
const Columns = Schema.Array(Schema.Struct({ name: Schema.String }));

it("names every column of the tables that is read, so decoding a row drops none of them", () => Effect.runPromise(Effect.gen(function* () {
  const db = yield* openTestDb();
  for (const [table, row] of Object.entries(TABLES)) {
    const columns = Schema.decodeUnknownSync(Columns)(db.raw.prepare(`PRAGMA table_info(${table})`).all())
      .map(({ name }) => name)
      .filter((name) => !UNREAD.includes(`${table}.${name}`));
    expect(Object.keys(row.fields).sort(), table).toEqual(columns.sort());
  }
  yield* db.close();
})));

it("fails a read whose row does not fit its schema", () => Effect.runPromise(Effect.gen(function* () {
  const db = yield* openTestDb();
  const failure = yield* Effect.flip(db.get(Schema.Struct({ n: Schema.Number }), `SELECT 'one' AS n`));
  expect(failure.code).toBe("db_error");
  expect(yield* db.get(Schema.Struct({ n: Schema.Number }), `SELECT 1 AS n WHERE 0`)).toBeUndefined();
  yield* db.close();
})));
