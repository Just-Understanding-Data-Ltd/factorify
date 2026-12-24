import { describe, expect, it } from "@effect/vitest";
import { getTableColumns, getTableName } from "drizzle-orm";
import { getTableConfig, type SQLiteTable } from "drizzle-orm/sqlite-core";
import { Effect, Schema } from "effect";
import { controlPlaneSchema } from "./schema";
import { pacingOff } from "@domains/bandit-arms/testing";
import { makeWorkflowSchedules } from "@domains/factories";
import { createWorkflowSchedulesFactory } from "@domains/factories/testing";
import { openTestDb } from "../testing";

// Until Drizzle migrations own the control-plane database, each Drizzle table must describe the
// table the hand-written DDL creates exactly, or Drizzle's types would lie about the rows.

const ColumnInfo = Schema.Array(
  Schema.Struct({
    name: Schema.String,
    type: Schema.String,
    notnull: Schema.Number,
    pk: Schema.Number,
    dflt_value: Schema.NullOr(Schema.String),
  }),
);
const IndexList = Schema.Array(Schema.Struct({ name: Schema.String, unique: Schema.Number, origin: Schema.String }));
/** An index on an expression has no column name. */
const IndexInfo = Schema.Array(Schema.Struct({ name: Schema.NullOr(Schema.String) }));

const sqlDefault = (value: string | number | boolean | null | undefined): string | null =>
  value === undefined || value === null ? null : typeof value === "string" ? `'${value}'` : String(Number(value));

const drizzleColumns = (table: SQLiteTable) =>
  Object.values(getTableColumns(table))
    .map((column) => ({
      name: column.name,
      type: column.getSQLType().toUpperCase(),
      notnull: column.notNull || column.primary ? 1 : 0,
      pk: column.primary ? 1 : 0,
      dflt_value: sqlDefault(
        typeof column.default === "string" || typeof column.default === "number" || typeof column.default === "boolean"
          ? column.default
          : null,
      ),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

const drizzleIndexes = (table: SQLiteTable) =>
  getTableConfig(table)
    .indexes.map((index) => ({
      name: index.config.name,
      unique: index.config.unique ? 1 : 0,
      columns: index.config.columns.map((column) => ("name" in column ? column.name : null)),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

describe("control-plane Drizzle tables", () => {
  const tables = Object.values(controlPlaneSchema);

  it.effect.each(tables.map((table) => [getTableName(table), table] as const))(
    "%s matches the hand-written DDL",
    ([name, table]) => Effect.gen(function* () {
      const db = yield* openTestDb();
      const columns = (yield* Schema.decodeUnknownEffect(ColumnInfo)(db.raw.prepare(`PRAGMA table_info(${name})`).all()))
        .map((column) => ({ ...column, notnull: column.notnull || column.pk ? 1 : 0, type: column.type.toUpperCase() }))
        .sort((a, b) => a.name.localeCompare(b.name));
      expect(drizzleColumns(table)).toEqual(columns);

      const indexes = (yield* Schema.decodeUnknownEffect(IndexList)(db.raw.prepare(`PRAGMA index_list(${name})`).all()))
        .filter((index) => index.origin === "c")
        .map((index) => ({
          name: index.name,
          unique: index.unique,
          columns: Schema.decodeUnknownSync(IndexInfo)(db.raw.prepare(`PRAGMA index_info(${index.name})`).all()).map(
            (column) => column.name,
          ),
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
      expect(drizzleIndexes(table)).toEqual(indexes);
    }),
  );

  it.effect("reads a row its test factory writes through the owning domain's service", () => Effect.gen(function* () {
    const db = yield* openTestDb();
    const row = createWorkflowSchedulesFactory({ cron_expr: "0 7 * * *", status: "paused" });
    yield* Effect.promise(() => db.orm.insert(controlPlaneSchema.workflowSchedules).values(row));
    const read = yield* makeWorkflowSchedules(db.orm, pacingOff).getSchedule(row.id);
    expect(read).toMatchObject({ ...row, upcomingRuns: [] });
  }));

  it.effect("reports a duplicate schedule id as a conflict through Drizzle's query error", () => Effect.gen(function* () {
    const db = yield* openTestDb();
    const schedules = makeWorkflowSchedules(db.orm, pacingOff);
    const input = { id: "sch_dup", name: "Dup", factoryId: "example-editorial", cronExpr: "0 7 * * *" };
    yield* schedules.createSchedule(input);
    const exit = yield* Effect.exit(schedules.createSchedule(input));
    expect(JSON.stringify(exit)).toContain('"code":"conflict"');
    expect(JSON.stringify(exit)).toContain("Already exists (workflow_schedules.id)");
  }));
});
