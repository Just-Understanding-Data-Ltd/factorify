import { Effect, Schema } from "effect";
import { expect, it } from "vitest";
import { openUseCaseTestDb } from "../use-cases/testing";
import { AnnotationRow, AuditLogRow, BanditArmRow, FactoryRow, QueueRow, RubricRow, RunRow } from "./rows";

const TABLES = {
  annotations: AnnotationRow,
  audit_log: AuditLogRow,
  bandit_arms: BanditArmRow,
  factories: FactoryRow,
  factory_runs: RunRow,
  queues: QueueRow,
  rubrics: RubricRow,
};
const Columns = Schema.Array(Schema.Struct({ name: Schema.String }));

it("names every column of the tables, so decoding a row drops none", () => Effect.runPromise(Effect.gen(function* () {
  const { db } = yield* openUseCaseTestDb;
  for (const [table, row] of Object.entries(TABLES)) {
    const columns = Schema.decodeUnknownSync(Columns)(db.raw.prepare(`PRAGMA table_info(${table})`).all()).map(({ name }) => name);
    expect(Object.keys(row.fields).sort(), table).toEqual(columns.sort());
  }
  yield* db.close();
})));

it("fails a read whose row does not fit its schema", () => Effect.runPromise(Effect.gen(function* () {
  const { db } = yield* openUseCaseTestDb;
  const failure = yield* Effect.flip(db.get(Schema.Struct({ n: Schema.Number }), `SELECT 'one' AS n`));
  expect(failure.code).toBe("db_error");
  expect(yield* db.get(Schema.Struct({ n: Schema.Number }), `SELECT 1 AS n WHERE 0`)).toBeUndefined();
  yield* db.close();
})));
