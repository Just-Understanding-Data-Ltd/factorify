import { counted } from "@factorify/application/control-plane/schemas";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { SearchFilter } from "@wb/components/shared/factory-filter";
import { Button } from "@wb/components/ui/button";
import { NativeSelect, nativeSelectOptions } from "@wb/components/ui/native-select";
import { TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/components/ui/table";
import { paginateOffsetRows, rowsMatching, sortDataTableRows, type SortableColumn } from "@wb/lib/data-table-utils";
import { plainClick } from "@wb/lib/routes";
import { pagesBefore, type TableChange, type TableUrlState } from "@wb/lib/table-url-state";
import { Icon } from "@wb/lib/icon";
import { ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, ChevronsUpDownIcon, ChevronUpIcon } from "@wb/lib/icons";
import { cn } from "@wb/lib/utils";

/** A column; one with a `sortValue` can be ordered by. The first says which row it is. */
export interface DataTableColumn<Row, Msg> extends SortableColumn<Row> {
  readonly header: string;
  /** Only a screen reader gets the heading: what is below it speaks for itself. */
  readonly headerHidden?: true;
  /** The heading is longer than what is below it, so it takes two lines where there is little room. */
  readonly headerWraps?: true;
  readonly align?: "right";
  /** May hold many words, so it gets a card's whole width. */
  readonly long?: true;
  readonly cellClass?: string;
  readonly render: (row: Row) => View.Content<Msg> | string | null;
}

interface TableOptions<Row, Msg> {
  readonly rows: ReadonlyArray<Row>;
  readonly rowKey: (row: Row) => string;
  readonly columns: ReadonlyArray<DataTableColumn<Row, Msg>>;
  readonly onRowClick?: (row: Row) => Msg;
  /** Puts the reader on a row: the arrow keys ask for the one above or below the row they are on. */
  readonly onStep?: (row: Row) => Msg;
}

/** Which way a column is ordered now, if it is, and what asks for the other way. */
interface Order<Msg> {
  readonly now: "ascending" | "descending" | "none";
  readonly onTurn: Msg;
}

/**
 * Rows under their columns: all there is to a table without a search or pages. The page scrolls and not the table, so
 * that its headings can stay in view. Where there is no room for columns each row is a card, with its first column on
 * top and the name of every other over its value; the headings that order it are a line of their own there.
 */
export const RowsTable = <Row, Msg>(
  h: Html.H<Msg>,
  { columns, onRowClick, onStep, orderOf = () => undefined, rowKey, rows }: TableOptions<Row, Msg> & { readonly orderOf?: (column: DataTableColumn<Row, Msg>) => Order<Msg> | undefined },
) => {
  const heading = (col: DataTableColumn<Row, Msg>) => {
    const order = orderOf(col);
    const isRight = col.align === "right";
    return TableHead(h, {
      class: cn(
        order ? "block" : "hidden",
        "h-auto p-0 text-xs @min-[44rem]/table:table-cell @min-[44rem]/table:h-9 @min-[44rem]/table:bg-background @min-[44rem]/table:px-3 @min-[44rem]/table:shadow-[inset_0_-1px_0_var(--border)] first:rounded-tl-xl last:rounded-tr-xl",
        isRight && "@min-[44rem]/table:text-right",
        col.headerWraps && "@max-[64rem]/table:whitespace-normal",
      ),
    })
      .key(col.id)
      .attrs({ scope: "col", "aria-sort": order?.now })
      .children(
        order
          ? h.button
              .attr("type", "button")
              .class(cn("inline-flex items-center gap-1 rounded-sm text-left outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring", isRight && "@min-[44rem]/table:text-right", order.now !== "none" && "text-foreground"))
              .on("click", () => order.onTurn)
              .children(
                col.header,
                Icon(h, order.now === "none" ? ChevronsUpDownIcon : order.now === "ascending" ? ChevronUpIcon : ChevronDownIcon, {
                  class: cn("size-3 shrink-0", order.now === "none" && "hidden opacity-50 @min-[44rem]/table:block"),
                }),
              )
          : h.span.class(cn(col.headerHidden && "sr-only")).children(col.header),
      );
  };
  const cell = (col: DataTableColumn<Row, Msg>, row: Row, isFirst: boolean) => {
    const isNamed = !isFirst && !col.headerHidden;
    return TableCell(h, {
      class: cn(
        "block min-w-0 p-0 align-top whitespace-normal break-words empty:hidden",
        isNamed && "before:block before:font-sans before:text-[11px] before:leading-4 before:text-muted-foreground before:content-[attr(data-label)] @min-[44rem]/table:before:hidden",
        "@min-[44rem]/table:table-cell @min-[44rem]/table:px-3 @min-[44rem]/table:py-2.5 @min-[44rem]/table:empty:table-cell",
        (isFirst || col.long || col.headerHidden) && "col-span-2",
        col.align === "right" && "tabular-nums @min-[44rem]/table:text-right",
        col.cellClass,
        // After the size of the text, which would set the height of a line too: the first lines of all cells are level.
        "leading-5",
      ),
    })
      .key(col.id)
      .attrs({ "data-label": isNamed ? col.header : undefined })
      .children(col.render(row));
  };

  /** What an arrow key asks for on the row at `index`. */
  const stepsFrom =
    (index: number, onStepTo: (row: Row) => Msg) =>
    ({ alt, ctrl, key, meta, shift }: Html.KeyPayload): Msg | undefined => {
      const to = alt || ctrl || meta || shift ? undefined : key === "ArrowDown" ? rows[index + 1] : key === "ArrowUp" ? rows[index - 1] : undefined;
      return to === undefined ? undefined : onStepTo(to);
    };

  return h.div.class("@container/table text-xs").children(
    h.table.class("block w-full @min-[44rem]/table:table").children(
      TableHeader(h, {
        class: cn(
          "static block bg-transparent backdrop-blur-none @min-[44rem]/table:sticky @min-[44rem]/table:top-13 @min-[44rem]/table:table-header-group @min-[44rem]/table:lg:top-0",
          columns.every((col) => orderOf(col) === undefined) && "hidden",
        ),
      }).children(
        h.tr
          .class(
            "flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2 before:text-muted-foreground before:content-['Sort_by'] @min-[44rem]/table:table-row @min-[44rem]/table:border-0! @min-[44rem]/table:before:hidden",
          )
          .children(columns.map(heading)),
      ),
      TableBody(h, { class: "block @min-[44rem]/table:table-row-group" }).children(
        rows.map((row, index) => {
          const cells = TableRow(h, {
            class: cn(
              "grid grid-cols-2 gap-x-4 gap-y-2.5 px-3 py-3 hover:bg-transparent @min-[44rem]/table:table-row @min-[44rem]/table:last:*:first:rounded-bl-xl @min-[44rem]/table:last:*:last:rounded-br-xl",
              onRowClick && "cursor-pointer hover:bg-muted/40 @min-[44rem]/table:hover:bg-transparent @min-[44rem]/table:hover:*:bg-muted/40",
            ),
          })
            .key(rowKey(row))
            .children(columns.map((col, place) => cell(col, row, place === 0)));
          const opens = onRowClick ? cells.on("click", plainClick(onRowClick(row)), { preventDefault: true }) : cells;
          return onStep ? opens.on("keydown", stepsFrom(index, onStep), { preventDefault: true }) : opens;
        }),
      ),
    ),
  );
};

/** The pages of a list that the control plane reads by cursor. */
interface CursorPages<Msg> {
  /** The cursors of the pages that the reader came by, in order. */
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
    readonly cursor?: CursorPages<Msg> | undefined;
    readonly emptyTitle?: string;
    /** What one of the rows is called, to count them by. */
    readonly noun?: string;
  },
) => {
  const { columns, url, search, onChange, cursor, noun = "row" } = opts;
  const found = search ? rowsMatching(opts.rows, url.q, search.words) : opts.rows;
  const sorted = sortDataTableRows(found, columns, url.sortKey, url.sortDir);
  const paged = paginateOffsetRows(sorted, url.page, url.pageSize);
  const shown = cursor ? sorted : paged.items;

  const orderOf = (col: DataTableColumn<Row, Msg>): Order<Msg> | undefined => {
    if (!col.sortValue) return undefined;
    const now = url.sortKey !== col.id ? "none" : url.sortDir === "asc" ? "ascending" : "descending";
    return { now, onTurn: onChange({ search: { sort: col.id, dir: now === "ascending" ? "desc" : "asc", page: null }, how: "replace" }) };
  };

  const footer = (count: View.Children<Msg, never>, turns: View.Children<Msg, never>) =>
    h.div.class("flex min-h-7 flex-wrap items-center justify-between gap-2 px-1 text-xs text-muted-foreground").children(
      h.div.class("flex items-center gap-2 tabular-nums").children(...count),
      h.div.class("flex items-center gap-1.5 tabular-nums").children(...turns),
    );
  const back = (disabled: boolean, message: Msg, words = "Previous") =>
    Button(h, { variant: "outline", size: "xs", props: { disabled } })
      .on("click", () => message)
      .children(Icon(h, ChevronLeftIcon, { class: "size-3.5" }), words);
  const next = (disabled: boolean, message: Msg) =>
    Button(h, { variant: "outline", size: "xs", props: { disabled } })
      .on("click", () => message)
      .children("Next", Icon(h, ChevronRightIcon, { class: "size-3.5" }));

  const cursorFooter = ({ history, page, onTurn }: CursorPages<Msg>) => {
    const isFirst = !url.cursor;
    // An address that is opened anew says where its page begins, but not which pages came before.
    const goesBackTo = isFirst || pagesBefore(history, url.cursor).length > 0 ? "Previous" : "First page";
    return footer(
      [
        h.span.children(
          page.totalCount === undefined
            ? `${counted(found.length, noun)} on this page${page.hasMore ? ", and there are more pages" : ""}`
            : page.totalCount === found.length
              ? counted(found.length, noun)
              : `Showing ${found.length} of ${counted(page.totalCount, noun)}`,
        ),
      ],
      isFirst && !page.hasMore ? [] : [back(isFirst, onTurn(null), goesBackTo), next(!page.hasMore || !page.nextCursor, onTurn(page.nextCursor))],
    );
  };

  const offsetFooter = () => {
    const { page, pageCount } = paged;
    const { pageSize } = url;
    const total = found.length;
    const turnTo = (to: number) => onChange({ search: { page: String(to) }, how: "push" });
    return footer(
      [
        h.span.children(pageCount === 1 ? counted(total, noun) : `${(page - 1) * pageSize + 1}-${Math.min(total, page * pageSize)} of ${counted(total, noun)}`),
        total > Math.min(...PAGE_SIZES)
          ? NativeSelect(h, {
              size: "sm",
              class: "w-32 text-xs",
              value: String(pageSize),
              onChange: ({ value }) => onChange({ search: { pageSize: value, page: null }, how: "replace" }),
            })
              .attr("aria-label", "How many to a page")
              .children(nativeSelectOptions(h, PAGE_SIZES.map((size) => ({ value: String(size), label: `${size} to a page` }))))
          : null,
      ],
      pageCount === 1
        ? []
        : [h.span.class("mr-1").children(`Page ${page} of ${pageCount}`), back(page <= 1, turnTo(page - 1)), next(page >= pageCount, turnTo(page + 1))],
    );
  };

  return h.div.class("space-y-3").children(
    search
      ? h.div.class("flex flex-wrap items-center gap-2").children(
          SearchFilter(h, search.placeholder, url.q, ({ value }) => onChange({ search: { q: value, page: null }, how: "replace" })),
        )
      : null,
    h.div.class("rounded-xl border border-border/60 bg-card/40").children(
      shown.length === 0
        ? h.div.class("flex flex-col items-center gap-3 px-4 py-10 text-center text-sm font-medium").children(
            cursor?.page.hasMore ? "Nothing on this page matches" : (opts.emptyTitle ?? "No records match"),
            search && url.q
              ? Button(h, { variant: "outline", size: "sm" })
                  .on("click", () => onChange({ search: { q: null, page: null }, how: "replace" }))
                  .children("Clear search")
              : null,
          )
        : RowsTable(h, { ...opts, rows: shown, orderOf }),
    ),
    cursor ? cursorFooter(cursor) : offsetFooter(),
  );
};
