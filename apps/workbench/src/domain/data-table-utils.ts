export type SortDirection = "asc" | "desc";

export interface SortableColumn<Row> {
  readonly id: string;
  readonly sortValue?: (row: Row) => string | number | null | undefined;
}

export const sortDataTableRows = <Row>(
  rows: ReadonlyArray<Row>,
  columns: ReadonlyArray<SortableColumn<Row>>,
  sortKey: string,
  sortDir: SortDirection,
): ReadonlyArray<Row> => {
  const col = columns.find((c) => c.id === sortKey);
  if (!col?.sortValue) return rows;
  const getter = col.sortValue;
  const mul = sortDir === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const va = getter(a);
    const vb = getter(b);
    if (va == null && vb == null) return 0;
    if (va == null) return 1;
    if (vb == null) return -1;
    if (typeof va === "number" && typeof vb === "number") {
      return (va - vb) * mul;
    }
    return String(va).localeCompare(String(vb)) * mul;
  });
};

/** The rows with the query in one of their words, whatever its case; all of them for an empty query. */
export const rowsMatching = <Row>(rows: ReadonlyArray<Row>, query: string, words: (row: Row) => ReadonlyArray<string | null | undefined>): ReadonlyArray<Row> => {
  const wanted = query.trim().toLowerCase();
  return wanted ? rows.filter((row) => words(row).some((word) => word?.toLowerCase().includes(wanted))) : rows;
};

/** One page of the rows; a page past the end is the last one. */
export const paginateOffsetRows = <Row>(rows: ReadonlyArray<Row>, page: number, pageSize: number) => {
  const pageCount = Math.max(1, Math.ceil(rows.length / pageSize));
  const clamped = Math.max(1, Math.min(pageCount, page));
  return { items: rows.slice((clamped - 1) * pageSize, clamped * pageSize), page: clamped, pageCount };
};
