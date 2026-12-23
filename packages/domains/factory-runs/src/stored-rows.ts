/**
 * The rows of any table of the control plane, as they are stored: to read them, find them and add them when only
 * the table's definition is known, as when runs and all that hangs on them go from one database to another. The
 * properties of a row have the names of its columns.
 */
import { getTableColumns, gt, inArray, sql } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import type { ControlPlaneSqlite } from "@factorify/runtime";

export type StoredRow = Readonly<Record<string, string | number | boolean | null>>;

/** Read at once, so that a table of any size takes little memory. */
const ROWS_PER_READ = 500;

/** The column that identifies a row. */
const keyColumn = (table: SQLiteTable) => {
  const [found] = Object.entries(getTableColumns(table)).filter(([, column]) => column.primary);
  return found && { name: found[0], column: found[1] };
};

/** What identifies the row in its table. */
export const keyOf = (table: SQLiteTable, row: StoredRow): string => String(row[keyColumn(table)?.name ?? ""]);

/** Every row, some at a time, in the order they were written: what was written first also sorts first where times are equal. */
export function* readStoredRows(db: ControlPlaneSqlite, table: SQLiteTable): Generator<ReadonlyArray<StoredRow>, void> {
  const order = sql`rowid`.mapWith(Number);
  let last = 0;
  while (true) {
    const read = db.select({ order, row: getTableColumns(table) }).from(table).where(gt(order, last)).orderBy(order).limit(ROWS_PER_READ).all();
    last = read.at(-1)?.order ?? last;
    if (read.length > 0) yield read.map(({ row }) => row);
    if (read.length < ROWS_PER_READ) return;
  }
}

/** Those of the rows with these keys that there are, by key. */
export const findStoredRows = (db: ControlPlaneSqlite, table: SQLiteTable, keys: ReadonlyArray<string>): ReadonlyMap<string, StoredRow> => {
  const key = keyColumn(table);
  if (key === undefined || keys.length === 0) return new Map();
  const found: ReadonlyArray<StoredRow> = db.select().from(table).where(inArray(key.column, [...keys])).all();
  return new Map(found.map((row) => [keyOf(table, row), row]));
};

/** Adds rows one by one with one prepared statement, which takes a third of the time of many rows in each statement. */
export const storedRowWriter = (db: ControlPlaneSqlite, table: SQLiteTable): ((row: StoredRow) => void) => {
  const placeholders = Object.fromEntries(Object.keys(getTableColumns(table)).map((name) => [name, sql.placeholder(name)]));
  const insert = db.insert(table).values(placeholders).prepare();
  return (row) => {
    insert.run(row);
  };
};
