import type { DatabaseSync } from "node:sqlite";
import { getTableColumns, getTableName, type AnyColumn } from "drizzle-orm";
import { getTableConfig, type SQLiteTable } from "drizzle-orm/sqlite-core";

export { fakeR2Config, openFakeR2 } from "./fake-r2";
export { failureOf, run, tempFolder } from "./run";

const defaultClause = ({ default: value }: AnyColumn): string => {
  if (typeof value === "string") return ` DEFAULT '${value}'`;
  return typeof value === "number" || typeof value === "boolean" ? ` DEFAULT ${Number(value)}` : "";
};

/**
 * Creates a table in a test database from its Drizzle definition. The control plane makes the real
 * one with DDL of its own, which drizzle-parity.test.ts holds equal to the definition.
 */
export function createTable(database: DatabaseSync, table: SQLiteTable): void {
  const columns = Object.values(getTableColumns(table)).map((column) => {
    const constraint = column.primary ? " PRIMARY KEY" : column.notNull ? " NOT NULL" : "";
    return `${column.name} ${column.getSQLType()}${constraint}${defaultClause(column)}`;
  });
  const uniques = getTableConfig(table).uniqueConstraints.map(
    (unique) => `UNIQUE(${unique.columns.map((column) => column.name).join(", ")})`,
  );
  database.exec(`CREATE TABLE ${getTableName(table)} (${[...columns, ...uniques].join(", ")})`);
}
