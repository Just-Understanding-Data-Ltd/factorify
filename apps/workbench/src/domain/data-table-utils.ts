export type SortDirection = "asc" | "desc";

export interface SortableColumn<Row> {
  readonly id: string;
  readonly sortValue?: (row: Row) => string | number | null | undefined;
}

export const sortDataTableRows = <Row>(
  rows: ReadonlyArray<Row>,
  columns: ReadonlyArray<SortableColumn<Row>>,
  sortKey: string | null,
  sortDir: SortDirection,
): ReadonlyArray<Row> => {
  if (!sortKey) return rows;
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

export const paginateOffsetRows = <Row>(
  rows: ReadonlyArray<Row>,
  page: number,
  pageSize: number,
): {
  readonly items: ReadonlyArray<Row>;
  readonly page: number;
  readonly pageCount: number;
  readonly totalCount: number;
} => {
  const safeSize = Math.max(1, pageSize);
  const pageCount = Math.max(1, Math.ceil(rows.length / safeSize));
  const clampedPage = Math.max(1, Math.min(pageCount, page));
  const start = (clampedPage - 1) * safeSize;
  return {
    items: rows.slice(start, start + safeSize),
    page: clampedPage,
    pageCount,
    totalCount: rows.length,
  };
};
