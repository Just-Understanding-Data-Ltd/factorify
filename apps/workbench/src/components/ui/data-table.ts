import { counted } from "@factorify/application/control-plane/schemas";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Button } from "@wb/components/ui/button";
import { Card, CardContent } from "@wb/components/ui/card";
import { Input } from "@wb/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@wb/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/components/ui/table";
import { paginateOffsetRows, rowsMatching, sortDataTableRows, type SortableColumn } from "@wb/domain/data-table-utils";
import type { TableChange, TableUrlState } from "@wb/domain/table-url-state";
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

/** A column; one with a `sortValue` can be ordered by. */
export interface DataTableColumn<Row, Msg> extends SortableColumn<Row> {
  readonly header: string;
  readonly align?: "right";
  readonly cellClass?: string;
  readonly render: (row: Row) => View.Content<Msg> | string | null;
}

const alignClass = ({ align }: { readonly align?: "right" }) => (align === "right" ? "text-right" : "text-left");

interface TableOptions<Row, Msg> {
  readonly rows: ReadonlyArray<Row>;
  readonly rowKey: (row: Row) => string;
  readonly columns: ReadonlyArray<DataTableColumn<Row, Msg>>;
  readonly onRowClick?: (row: Row) => Msg;
}

/** Rows under their columns: all there is to a table without a search or pages. */
export const RowsTable = <Row, Msg>(
  h: Html.H<Msg>,
  opts: TableOptions<Row, Msg> & {
    readonly containerClass?: string;
    /** What stands over a column in place of its name. */
    readonly head?: (column: DataTableColumn<Row, Msg>) => View.Content<Msg>;
  },
) => {
  const { columns, onRowClick, head = ({ header }) => header } = opts;
  return Table(h, { containerClass: opts.containerClass }).children(
    TableHeader(h).children(TableRow(h).children(columns.map((col) => TableHead(h, { class: alignClass(col) }).key(col.id).children(head(col))))),
    TableBody(h).children(
      opts.rows.map((row) => {
        const rowEl = TableRow(h, { class: onRowClick ? "cursor-pointer" : undefined }).key(opts.rowKey(row));
        return (onRowClick ? rowEl.on("click", () => onRowClick(row)) : rowEl).children(
          columns.map((col) => TableCell(h, { class: cn(alignClass(col), col.cellClass) }).key(col.id).children(col.render(row))),
        );
      }),
    ),
  );
};

/** The pages of a list that the control plane reads by cursor. */
interface CursorPages<Msg> {
  /** The cursors of the pages before this one. */
  readonly history: ReadonlyArray<string>;
  readonly page: { readonly hasMore: boolean; readonly nextCursor: string | null; readonly totalCount?: number };
  /** Asks for the page after `next`, or for the one before when it is null. */
  readonly onTurn: (next: string | null) => Msg;
}

const PAGE_SIZES = [10, 25, 50];

/**
 * The table of every list page. Its search, order and page live in the address, so that a view can be shared:
 * it reads them from `url`, and asks for others with `onChange`. Without `cursor` it holds all rows, and pages them itself.
 */
export const DataTable = <Row, Msg>(
  h: Html.H<Msg>,
  opts: TableOptions<Row, Msg> & {
    readonly url: TableUrlState;
    readonly onChange: (change: TableChange) => Msg;
    /** The search box, and the words of a row that it looks in. */
    readonly search?: { readonly placeholder: string; readonly words: (row: Row) => ReadonlyArray<string | null | undefined> };
    readonly toolbarRight?: (found: ReadonlyArray<Row>) => View.Content<Msg>;
    readonly cursor?: CursorPages<Msg>;
    readonly emptyTitle?: string;
    readonly maxHeightClass?: string;
  },
) => {
  const { url, search, onChange, cursor } = opts;
  const found = search ? rowsMatching(opts.rows, url.q, search.words) : opts.rows;
  const sorted = sortDataTableRows(found, opts.columns, url.sortKey, url.sortDir);
  const paged = paginateOffsetRows(sorted, url.page, url.pageSize);
  const shown = cursor ? sorted : paged.items;

  const footer = (count: ReadonlyArray<View.Content<Msg>>, turns: ReadonlyArray<View.Content<Msg>>) =>
    h.div.class("flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-border/60 text-xs text-muted-foreground").children(
      h.div.class("flex items-center gap-2 font-mono text-[11px]").children(...count),
      h.div.class("flex items-center gap-1.5").children(...turns),
    );
  const back = (label: string, disabled: boolean, message: Msg) =>
    Button(h, { variant: "outline", size: "xs", props: { disabled } })
      .on("click", () => message)
      .children(Icon(h, ChevronLeftIcon, { class: "size-3.5" }), label);
  const next = (disabled: boolean, message: Msg) =>
    Button(h, { variant: "outline", size: "xs", props: { disabled } })
      .on("click", () => message)
      .children("Next", Icon(h, ChevronRightIcon, { class: "size-3.5" }));

  const cursorFooter = ({ history, page, onTurn }: CursorPages<Msg>) =>
    footer(
      [
        h.span.children(
          page.totalCount === undefined
            ? `${counted(found.length, "row")} on this page${page.hasMore ? ", and there are more pages" : ""}`
            : `Showing ${found.length} of ${page.totalCount}`,
        ),
      ],
      [back("Previous", history.length === 0, onTurn(null)), next(!page.hasMore || !page.nextCursor, onTurn(page.nextCursor))],
    );

  const offsetFooter = () => {
    const { page, pageCount } = paged;
    const { pageSize } = url;
    const total = found.length;
    const turnTo = (to: number) => onChange({ search: { page: String(to) }, how: "push" });
    return footer(
      [
        h.span.children(`${total === 0 ? 0 : (page - 1) * pageSize + 1}-${Math.min(total, page * pageSize)} of ${total}`),
        NativeSelect(h, {
          size: "sm",
          class: "h-7 w-20 text-[11px] font-mono bg-zinc-900",
          value: String(pageSize),
          onChange: ({ value }) => onChange({ search: { pageSize: value, page: null }, how: "replace" }),
        }).children(PAGE_SIZES.map((size) => NativeSelectOption(h).key(String(size)).attr("value", String(size)).children(`${size}/pg`))),
      ],
      [
        h.span.class("font-mono text-[11px] mr-1").children(`Page ${page} / ${pageCount}`),
        back("Prev", page <= 1, turnTo(Math.max(1, page - 1))),
        next(page >= pageCount, turnTo(Math.min(pageCount, page + 1))),
      ],
    );
  };

  const head = (col: DataTableColumn<Row, Msg>) => {
    if (!col.sortValue) return h.span.class("uppercase tracking-wider").children(col.header);
    const active = url.sortKey === col.id;
    const dir = active && url.sortDir === "asc" ? "desc" : "asc";
    return h.button
      .attr("type", "button")
      .class(
        cn(
          "inline-flex items-center gap-1 hover:text-foreground transition-colors uppercase tracking-wider",
          col.align === "right" ? "ml-auto" : "",
          active ? "text-foreground" : "text-muted-foreground",
        ),
      )
      .on("click", () => onChange({ search: { sort: col.id, dir, page: null }, how: "replace" }))
      .children(
        h.span.children(col.header),
        Icon(h, active ? (url.sortDir === "asc" ? ChevronUpIcon : ChevronDownIcon) : ChevronsUpDownIcon, { class: "size-3 opacity-75" }),
      );
  };

  return Card(h, { size: "sm", class: "bg-zinc-950/90 border-border/70 max-w-full overflow-hidden" }).children(
    CardContent(h, { class: "space-y-3 max-w-full" }).children(
      search
        ? h.div.class("flex flex-wrap items-center justify-between gap-2").children(
            h.div.class("flex flex-wrap items-center gap-2 flex-1 min-w-0").children(
              h.div.class("relative flex-1 min-w-[180px] max-w-xs").children(
                Icon(h, SearchIcon, { class: "size-3.5 text-muted-foreground absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" }),
                Input(h, {
                  class: "h-8 pl-8 text-xs bg-zinc-900",
                  props: { value: url.q },
                  onUpdate: ({ value }) => onChange({ search: { q: value, page: null }, how: "replace" }),
                }).attr("placeholder", search.placeholder),
              ),
            ),
            opts.toolbarRight ? h.div.class("flex items-center gap-2 shrink-0").children(opts.toolbarRight(found)) : null,
          )
        : null,

      shown.length === 0
        ? h.div.class("rounded-md border border-dashed border-border/60 py-10 px-4 text-center space-y-1").children(
            h.div.class("text-sm font-medium text-foreground").children(cursor?.page.hasMore ? "Nothing on this page matches" : (opts.emptyTitle ?? "No records match")),
          )
        : RowsTable(h, { ...opts, rows: shown, containerClass: opts.maxHeightClass ?? "lg:max-h-[calc(100vh-300px)]", head }),

      cursor ? cursorFooter(cursor) : offsetFooter(),
    ),
  );
};
