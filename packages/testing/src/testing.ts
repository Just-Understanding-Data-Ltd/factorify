import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getTableColumns, getTableName, type AnyColumn } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-sqlite";
import { getTableConfig, SQLiteDialect, type SQLiteTable } from "drizzle-orm/sqlite-core";
import { Effect } from "effect";
import { onTestFinished } from "vitest";

export { fakeR2Config, openFakeR2 } from "./fake-r2";
export { failureOf, run, tempFolder } from "./run";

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

/** A control-plane database in memory with these tables. */
export const openTestDb = (...tables: ReadonlyArray<SQLiteTable>) => {
  const raw = new DatabaseSync(":memory:");
  for (const table of tables) createTable(raw, table);
  return { raw, db: drizzle({ client: raw }) };
};

/** A folder of the test that asks for it, removed when that test and its `afterEach` hooks are done. */
export const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "factorify-test-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

export const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);

/** When it was so many minutes ago, as the control plane stores a time. */
export const minutesAgo = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();
