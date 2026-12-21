import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import { Card, CardContent } from "@wb/components/ui/card";
import { Input } from "@wb/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@wb/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/components/ui/table";
import {
  paginateOffsetRows,
  sortDataTableRows,
  type SortDirection,
} from "@wb/domain/data-table-utils";
import { Icon } from "@wb/lib/icon";
import {
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ChevronsUpDownIcon,
  ChevronUpIcon,
  SearchIcon,
} from "@wb/lib/icons";
import { cn } from "@wb/lib/utils";

export type { SortDirection };
export { paginateOffsetRows, sortDataTableRows };

export interface DataTableColumn<Row, Msg> {
  readonly id: string;
  readonly header: string;
  readonly align?: "left" | "right";
  readonly sortable?: boolean;
  readonly sortValue?: (row: Row) => string | number | null | undefined;
  readonly headerClass?: string;
  readonly cellClass?: string;
  readonly render: (row: Row) => View.Content<Msg> | string | null;
}

export type DataTablePagination<Msg> =
  | {
      readonly mode: "cursor";
      readonly shownCount: number;
      readonly totalCount?: number | undefined;
      readonly hasPrev: boolean;
      readonly hasNext: boolean;
      readonly onPrev: Msg;
      readonly onNext: Msg;
    }
  | {
      readonly mode: "offset";
      readonly page: number;
      readonly pageSize: number;
      readonly totalCount: number;
      readonly pageSizeOptions?: ReadonlyArray<number>;
      readonly onPageChange: (nextPage: number) => Msg;
      readonly onPageSizeChange?: (nextSize: number) => Msg;
    };

export interface DataTableSearchConfig<Msg> {
  readonly value: string;
  readonly placeholder?: string;
  readonly onInput: (value: string) => Msg;
}

export interface DataTableSortConfig<Msg> {
  readonly sortKey: string | null;
  readonly sortDir: SortDirection;
  readonly onSort: (key: string, nextDir: SortDirection) => Msg;
}

/**
 * Single generalisable React-Admin-style DataTable for all Factorify Workbench pages.
 * Supports declarative columns, sorting, search & custom filter toolbar,
 * cursor-keyset AND offset pagination, bounded desktop viewport width/height, and sticky headers.
 */
export const DataTable = <Row, Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly rows: ReadonlyArray<Row>;
    readonly rowKey: (row: Row) => string;
    readonly columns: ReadonlyArray<DataTableColumn<Row, Msg>>;
    readonly search?: DataTableSearchConfig<Msg>;
    readonly filters?: View.Content<Msg>;
    readonly toolbarRight?: View.Content<Msg>;
    readonly sort?: DataTableSortConfig<Msg>;
    readonly pagination?: DataTablePagination<Msg>;
    readonly emptyTitle?: string;
    readonly emptyDescription?: string;
    readonly onRowClick?: (row: Row) => Msg;
    readonly maxHeightClass?: string;
  },
) => {
  const { search, sort, onRowClick } = opts;
  const sortedRows = sort
    ? sortDataTableRows(opts.rows, opts.columns, sort.sortKey, sort.sortDir)
    : opts.rows;

  const displayRows =
    opts.pagination && opts.pagination.mode === "offset" && opts.rows.length > opts.pagination.pageSize
      ? paginateOffsetRows(sortedRows, opts.pagination.page, opts.pagination.pageSize).items
      : sortedRows;

  const hasToolbar = Boolean(search || opts.filters || opts.toolbarRight);
  const cursorPage = opts.pagination?.mode === "cursor" ? opts.pagination : undefined;
  const offsetPage = opts.pagination?.mode === "offset" ? opts.pagination : undefined;

  return Card(h, { size: "sm", class: "bg-zinc-950/90 border-border/70 max-w-full overflow-hidden" }).children(
    CardContent(h, { class: "space-y-3 max-w-full" }).children(
      hasToolbar
        ? h.div.class("flex flex-wrap items-center justify-between gap-2").children(
            h.div.class("flex flex-wrap items-center gap-2 flex-1 min-w-0").children(
              search
                ? h.div.class("relative flex-1 min-w-[180px] max-w-xs").children(
                    Icon(h, SearchIcon, { class: "size-3.5 text-muted-foreground absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" }),
                    Input(h, {
                      class: "h-8 pl-8 text-xs bg-zinc-900",
                      props: { value: search.value },
                      onUpdate: ({ value }) => search.onInput(value),
                    }).attr("placeholder", search.placeholder ?? "Filter rows..."),
                  )
                : null,
              opts.filters ?? null,
            ),
            opts.toolbarRight ? h.div.class("flex items-center gap-2 shrink-0").children(opts.toolbarRight) : null,
          )
        : null,

      displayRows.length === 0
        ? h.div.class("rounded-md border border-dashed border-border/60 py-10 px-4 text-center space-y-1").children(
            h.div.class("text-sm font-medium text-foreground").children(opts.emptyTitle ?? "No records match"),
            opts.emptyDescription
              ? h.p.class("text-xs text-muted-foreground").children(opts.emptyDescription)
              : null,
          )
        : Table(h, {
            containerClass: opts.maxHeightClass ?? "lg:max-h-[calc(100vh-300px)]",
          }).children(
            TableHeader(h).children(
              TableRow(h).children(
                opts.columns.map((col) => {
                  const sortable = sort && (col.sortable ?? Boolean(col.sortValue)) ? sort : undefined;
                  const isActive = sort?.sortKey === col.id;
                  const nextDir: SortDirection = isActive && sort?.sortDir === "asc" ? "desc" : "asc";
                  return TableHead(h, {
                    class: cn(col.align === "right" ? "text-right" : "text-left", col.headerClass),
                  })
                    .key(col.id)
                    .children(
                      sortable
                        ? h.button
                            .attr("type", "button")
                            .class(
                              cn(
                                "inline-flex items-center gap-1 hover:text-foreground transition-colors uppercase tracking-wider",
                                col.align === "right" ? "ml-auto" : "",
                                isActive ? "text-foreground" : "text-muted-foreground",
                              ),
                            )
                            .on("click", () => sortable.onSort(col.id, nextDir))
                            .children(
                              h.span.children(col.header),
                              Icon(
                                h,
                                isActive
                                  ? sortable.sortDir === "asc"
                                    ? ChevronUpIcon
                                    : ChevronDownIcon
                                  : ChevronsUpDownIcon,
                                { class: "size-3 opacity-75" },
                              ),
                            )
                        : h.span.class("uppercase tracking-wider").children(col.header),
                    );
                }),
              ),
            ),
            TableBody(h).children(
              displayRows.map((row) => {
                const rowEl = TableRow(h, {
                  class: onRowClick ? "cursor-pointer" : undefined,
                }).key(opts.rowKey(row));
                const boundRow = onRowClick ? rowEl.on("click", () => onRowClick(row)) : rowEl;
                return boundRow.children(
                  opts.columns.map((col) =>
                    TableCell(h, {
                      class: cn(col.align === "right" ? "text-right" : "text-left", col.cellClass),
                    })
                      .key(col.id)
                      .children(col.render(row)),
                  ),
                );
              }),
            ),
          ),

      // Unified Cursor-Keyset / Offset Pagination Footer
      opts.pagination
        ? cursorPage
          ? h.div.class("flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-border/60 text-xs text-muted-foreground").children(
              h.div.class("flex items-center gap-2 font-mono text-[11px]").children(
                h.span.children(
                  cursorPage.totalCount !== undefined
                    ? `Showing ${cursorPage.shownCount} of ${cursorPage.totalCount}`
                    : `Showing ${cursorPage.shownCount} rows`,
                ),
                Badge(h, { variant: "outline", class: "text-[10px] font-mono" }).children("keyset"),
              ),
              h.div.class("flex items-center gap-1.5").children(
                Button(h, { variant: "outline", size: "xs" })
                  .disabled(!cursorPage.hasPrev)
                  .on("click", () => cursorPage.onPrev)
                  .children(Icon(h, ChevronLeftIcon, { class: "size-3.5" }), "Previous"),
                Button(h, { variant: "outline", size: "xs" })
                  .disabled(!cursorPage.hasNext)
                  .on("click", () => cursorPage.onNext)
                  .children("Next", Icon(h, ChevronRightIcon, { class: "size-3.5" })),
              ),
            )
          : (() => {
              const p = offsetPage;
              if (!p) return null;
              const { onPageSizeChange } = p;
              const pageCount = Math.max(1, Math.ceil(p.totalCount / Math.max(1, p.pageSize)));
              const startIdx = p.totalCount === 0 ? 0 : (p.page - 1) * p.pageSize + 1;
              const endIdx = Math.min(p.totalCount, p.page * p.pageSize);
              const sizeChoices = p.pageSizeOptions ?? [10, 25, 50];
              return h.div.class("flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-border/60 text-xs text-muted-foreground").children(
                h.div.class("flex items-center gap-2 font-mono text-[11px]").children(
                  h.span.children(`${startIdx}-${endIdx} of ${p.totalCount}`),
                  onPageSizeChange
                    ? NativeSelect(h, {
                        size: "sm",
                        class: "h-7 w-20 text-[11px] font-mono bg-zinc-900",
                        value: String(p.pageSize),
                        onChange: ({ value }) => onPageSizeChange(Number(value) || p.pageSize),
                      }).children(
                        sizeChoices.map((sz) =>
                          NativeSelectOption(h).key(String(sz)).attr("value", String(sz)).children(`${sz}/pg`),
                        ),
                      )
                    : null,
                ),
                h.div.class("flex items-center gap-1.5").children(
                  h.span.class("font-mono text-[11px] mr-1").children(`Page ${p.page} / ${pageCount}`),
                  Button(h, { variant: "outline", size: "xs" })
                    .disabled(p.page <= 1)
                    .on("click", () => p.onPageChange(Math.max(1, p.page - 1)))
                    .children(Icon(h, ChevronLeftIcon, { class: "size-3.5" }), "Prev"),
                  Button(h, { variant: "outline", size: "xs" })
                    .disabled(p.page >= pageCount)
                    .on("click", () => p.onPageChange(Math.min(pageCount, p.page + 1)))
                    .children("Next", Icon(h, ChevronRightIcon, { class: "size-3.5" })),
                ),
              );
            })()
        : null,
    ),
  );
};
