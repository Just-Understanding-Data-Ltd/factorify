import { DatabaseSync } from "node:sqlite";
import { getTableColumns, getTableName } from "drizzle-orm";
import { getTableConfig, type SQLiteTable } from "drizzle-orm/sqlite-core";
import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { controlPlaneSchema } from "./schema";
import { makeWorkflowSchedules } from "@tx-agent-kit/factories";
import { createWorkflowSchedulesFactory } from "@tx-agent-kit/factories/testing";
import { createControlPlaneRunsTable } from "@tx-agent-kit/factory-runs/testing";
import { runMigrations } from "./migrations";
import { openSqliteDb, type SqliteDb } from "./sqlite";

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

const migrated = async (): Promise<SqliteDb> => {
  const db = await Effect.runPromise(openSqliteDb(":memory:"));
  await Effect.runPromise(runMigrations(db));
  return db;
};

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

  it.each(tables.map((table) => [getTableName(table), table] as const))(
    "%s matches the hand-written DDL",
    async (name, table) => {
      const db = await migrated();
      const columns = Schema.decodeUnknownSync(ColumnInfo)(db.raw.prepare(`PRAGMA table_info(${name})`).all())
        .map((column) => ({ ...column, notnull: column.notnull || column.pk ? 1 : 0, type: column.type.toUpperCase() }))
        .sort((a, b) => a.name.localeCompare(b.name));
      expect(drizzleColumns(table)).toEqual(columns);

      const indexes = Schema.decodeUnknownSync(IndexList)(db.raw.prepare(`PRAGMA index_list(${name})`).all())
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
      db.raw.close();
    },
  );

  // factory_runs has no control-plane Drizzle declaration yet, so domain tests build it from the
  // factory-runs testing DDL, which must equal the migrated table column for column.
  it("factory_runs test DDL matches the migrated table", async () => {
    const tableInfo = (raw: DatabaseSync) =>
      [...Schema.decodeUnknownSync(ColumnInfo)(raw.prepare(`PRAGMA table_info(factory_runs)`).all())].sort((a, b) =>
        a.name.localeCompare(b.name),
      );
    const db = await migrated();
    const testDb = new DatabaseSync(":memory:");
    createControlPlaneRunsTable(testDb);
    expect(tableInfo(testDb)).toEqual(tableInfo(db.raw));
    testDb.close();
    db.raw.close();
  });

  it("reads a row its test factory writes through the owning domain's service", async () => {
    const db = await migrated();
    const row = createWorkflowSchedulesFactory({ cron_expr: "0 7 * * *", status: "paused" });
    await db.orm.insert(controlPlaneSchema.workflowSchedules).values(row);
    const read = await Effect.runPromise(makeWorkflowSchedules(db.orm).getSchedule(row.id));
    expect(read).toMatchObject({ ...row, upcomingRuns: [] });
    db.raw.close();
  });

  it("reports a duplicate schedule id as a conflict through Drizzle's query error", async () => {
    const db = await migrated();
    const schedules = makeWorkflowSchedules(db.orm);
    const input = { id: "sch_dup", name: "Dup", factoryId: "example-editorial", cronExpr: "0 7 * * *" };
    await Effect.runPromise(schedules.createSchedule(input));
    const exit = await Effect.runPromiseExit(schedules.createSchedule(input));
    expect(JSON.stringify(exit)).toContain('"code":"conflict"');
    expect(JSON.stringify(exit)).toContain("Already exists (workflow_schedules.id)");
    db.raw.close();
  });
});
