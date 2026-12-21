import type { Html } from "effect/ui/html"
import { cn } from "@wb/lib/utils"

interface ClassOption {
  readonly class?: string | undefined
  readonly containerClass?: string | undefined
}

/**
 * Bounded enterprise table container: never exceeds desktop viewport width or height,
 * scrolls cleanly inside its frame, and pairs with sticky TableHeader.
 */
export const Table = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.table
    .class(cn("w-full max-w-full caption-bottom text-xs sm:text-sm", options.class))
    .attr("data-slot", "table")
    .forward((table) =>
      h.div
        .class(
          cn(
            "relative w-full max-w-full overflow-x-auto overflow-y-auto lg:max-h-[calc(100vh-280px)] rounded-md",
            options.containerClass,
          ),
        )
        .attr("data-slot", "table-container")
        .children(table),
    )

/** Sticky `<thead>` so column labels remain visible while scrolling bounded tables. */
export const TableHeader = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.thead
    .class(cn("sticky top-0 z-10 bg-zinc-950/95 backdrop-blur-xs [&_tr]:border-b", options.class))
    .attr("data-slot", "table-header")

/** The `<tbody>`. */
export const TableBody = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.tbody.class(cn("[&_tr:last-child]:border-0", options.class)).attr("data-slot", "table-body")

/** The `<tfoot>`, for totals. */
export const TableFooter = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.tfoot
    .class(cn("bg-muted/50 border-t font-medium [&>tr]:last:border-b-0", options.class))
    .attr("data-slot", "table-footer")

/** A row. Mark a selected one with `.attr("data-state", "selected")`. */
export const TableRow = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.tr
    .class(
      cn(
        "hover:bg-muted/50 data-[state=selected]:bg-muted border-b transition-colors has-aria-expanded:bg-muted/50",
        options.class,
      ),
    )
    .attr("data-slot", "table-row")

/** A header cell: `TableHead(h, { class: "text-right" }).children("Amount")`. */
export const TableHead = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.th
    .class(
      cn(
        "text-muted-foreground h-9 px-2.5 text-left align-middle text-[11px] font-medium whitespace-nowrap [&:has([role=checkbox])]:pr-0",
        options.class,
      ),
    )
    .attr("data-slot", "table-head")

/** A data cell: `TableCell(h, { class: "font-medium" }).children("INV001")`. */
export const TableCell = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.td
    .class(
      cn(
        "px-2.5 py-2 align-middle whitespace-nowrap [&:has([role=checkbox])]:pr-0",
        options.class,
      ),
    )
    .attr("data-slot", "table-cell")

/** A caption, drawn below the table. */
export const TableCaption = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.caption.class(cn("text-muted-foreground mt-4 text-sm", options.class)).attr("data-slot", "table-caption")
