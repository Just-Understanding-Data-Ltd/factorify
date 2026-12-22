import { Schema } from "effect";
import {
  extractExtendedColumnType,
  getTableColumns,
  getTableName,
  SQL,
  type AnyColumn,
  type InferInsertModel,
  type Table,
} from "drizzle-orm";
import { createInsertSchema } from "drizzle-orm/effect-schema";

const BASE_EPOCH_MS = Date.UTC(2026, 0, 1, 0, 0, 0);

let sequence = 0;

/** Start the ids and numbers of built rows from one again. */
export function resetRowSequence(): void {
  sequence = 0;
}

type ColumnData = AnyColumn["_"]["data"];

/** A value for a column the test did not name: null where allowed, then the column's own default, then made up. */
function columnValue(table: string, key: string, column: AnyColumn, seq: number): ColumnData {
  if (!column.notNull) return null;
  if (column.hasDefault && column.default !== undefined && !(column.default instanceof SQL)) return column.default;
  const [firstEnumValue] = column.enumValues ?? [];
  if (firstEnumValue !== undefined) return firstEnumValue;
  switch (extractExtendedColumnType(column).type) {
    case "boolean":
      return false;
    case "number":
      return /_(?:at|ms)$/.test(column.name) ? BASE_EPOCH_MS + seq * 1000 : seq;
    default:
      return column.primary ? `${table}_${String(seq).padStart(6, "0")}` : `${key}_${seq}`;
  }
}

/**
 * Builds rows to insert into a table in tests. The test names the columns it cares about; the rest
 * get valid values, and the whole row is checked against the table's own schema.
 */
export function rowBuilder<TTable extends Table>(
  table: TTable,
): (overrides?: Partial<InferInsertModel<TTable>>) => InferInsertModel<TTable> {
  const name = getTableName(table);
  const columns = Object.entries(getTableColumns(table));
  const check = Schema.decodeUnknownSync(Schema.toType(createInsertSchema(table)));
  return (overrides) => {
    sequence += 1;
    const row: Record<string, ColumnData> = {};
    for (const [key, column] of columns) row[key] = columnValue(name, key, column, sequence);
    for (const [key, value] of Object.entries(overrides ?? {})) if (value !== undefined) row[key] = value;
    return check(row);
  };
}
