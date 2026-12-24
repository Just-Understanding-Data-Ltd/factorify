import { DatabaseSync } from "node:sqlite";
import { getTableColumns, getTableName, type AnyColumn } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-sqlite";
import { getTableConfig, SQLiteDialect, type SQLiteTable } from "drizzle-orm/sqlite-core";
import { Effect } from "effect";
import { onTestFinished, vi } from "vitest";

export { fakeR2Config, openFakeR2 } from "./fake-r2";
export { type Files, git, GIT_ALONE, makeRemote, writeFiles } from "./git";
export { failureOf, freePort, guardsOf, interceptFetch, isAlive, must, parseJson, run, serve, tempDir } from "./run";

const defaultClause = ({ default: value }: AnyColumn): string => {
  if (typeof value === "string") return ` DEFAULT '${value}'`;
  return typeof value === "number" || typeof value === "boolean" ? ` DEFAULT ${Number(value)}` : "";
};

const dialect = new SQLiteDialect();

/**
 * Creates a table from its Drizzle definition, with its unique constraints and indexes. The control
 * plane makes the real one with DDL of its own, which drizzle-parity.test.ts holds equal to the definition.
 */
const createTable = (database: DatabaseSync, table: SQLiteTable): void => {
  const name = getTableName(table);
  const config = getTableConfig(table);
  const columns = Object.values(getTableColumns(table)).map((column) => {
    const constraint = column.primary ? " PRIMARY KEY" : column.notNull ? " NOT NULL" : "";
    return `${column.name} ${column.getSQLType()}${constraint}${column.isUnique ? " UNIQUE" : ""}${defaultClause(column)}`;
  });
  const uniques = config.uniqueConstraints.map(
    (unique) => `UNIQUE(${unique.columns.map((column) => column.name).join(", ")})`,
  );
  database.exec(`CREATE TABLE ${name} (${[...columns, ...uniques].join(", ")})`);
  for (const index of config.indexes) {
    const on = index.config.columns.map((column) => ("name" in column ? column.name : dialect.sqlToQuery(column).sql)).join(", ");
    const where = index.config.where ? ` WHERE ${dialect.sqlToQuery(index.config.where).sql}` : "";
    database.exec(`CREATE ${index.config.unique ? "UNIQUE " : ""}INDEX ${index.config.name} ON ${name}(${on})${where}`);
  }
};

/** The database, closed when the test that asks for it is done, unless the test closes it itself. */
export const closeWithTest = (database: DatabaseSync): DatabaseSync => {
  onTestFinished(() => {
    if (database.isOpen) database.close();
  });
  return database;
};

/** A control-plane database in memory with these tables, for the test under way. */
export const openTestDb = (...tables: ReadonlyArray<SQLiteTable>) => {
  const raw = closeWithTest(new DatabaseSync(":memory:"));
  for (const table of tables) createTable(raw, table);
  return { raw, db: drizzle({ client: raw }) };
};

/** Notes every statement that is prepared from here on. What it gives puts an end to that, and tells how SQLite looks up their rows. */
const watchPlans = (raw: DatabaseSync) => {
  const prepare = vi.spyOn(raw, "prepare");
  return (): ReadonlyArray<string> => {
    const statements = prepare.mock.calls.map(([statement]) => statement);
    prepare.mockRestore();
    return statements.flatMap((statement) =>
      raw
        .prepare(`EXPLAIN QUERY PLAN ${statement.replaceAll("?", "1")}`)
        .all()
        .flatMap(({ detail }) => (/^(?:SEARCH|SCAN) /.test(String(detail)) ? [String(detail)] : [])),
    );
  };
};

/** How SQLite looks up the rows of every statement that `read` prepares: a line for each table. */
export const plansOf = (raw: DatabaseSync, read: () => void): ReadonlyArray<string> => {
  const plans = watchPlans(raw);
  read();
  return plans();
};

/** The same for what an effect reads. */
export const plansOfEffect = <A, E, R>(raw: DatabaseSync, read: Effect.Effect<A, E, R>): Effect.Effect<ReadonlyArray<string>, E, R> =>
  Effect.suspend(() => Effect.map(read, watchPlans(raw)));

/** When it was so many minutes ago, as the control plane stores a time. */
export const minutesAgo = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();
