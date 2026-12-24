/** What the lists of a run's page share: their buttons, and a table whose rows can open. */
import { Effect, Option, Schema } from "effect";
import { Command, Renderer, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import { Button } from "@wb/components/ui/button";
import { Chevron } from "@wb/features/runs/components/chevron";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/components/ui/table";
import { cn } from "@wb/lib/utils";

/** Marks a row that `showRow` is to find, with `.at` its id. */
export const HistoryRow = Html.ref("HistoryTable.row", "tr");
const Below = Html.ref("HistoryTable.below", "tr");

/** The command behind `showRow`. */
export const ShowRow = Command.make("Runs.showRow", { args: { id: Schema.String } }, ({ id }) =>
  Effect.gen(function* () {
    const refs = yield* Renderer.Refs;
    const page = yield* Html.Host;
    // The row last, so that it is in view even where what is below it takes more room than there is.
    for (const ref of [Below.at(id), HistoryRow.at(id)]) {
      const row = yield* refs.lookup(ref);
      if (Option.isSome(row)) page.scrollIntoView(row.value, { block: "nearest" });
    }
  }),
);

/** Brings an open row into view, with as much of what is below it as fits. */
export const showRow = (id: string) => ShowRow.make({ id }).pipe(Command.asNoop);

/** The arrow of a row that opens, as a button, so that the keyboard reaches it. The row itself hears the click. */
export const RowArrow = <Msg>(h: Html.H<Msg>, open: boolean, of: string) =>
  h.button
    .class("flex rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring")
    .attrs({ type: "button", "aria-expanded": `${open}`, "aria-label": `Details of ${of}` })
    .children(Chevron(h, open));

/** How many attempts there were by then. It stands out where one of them failed: a review begins an attempt too, and nothing went wrong then. */
export const AttemptCount = <Msg>(h: Html.H<Msg>, count: number, afterFailure: boolean) =>
  h.span.class(afterFailure ? "text-amber-300" : "text-muted-foreground").attrs(afterFailure ? { title: "An attempt before this one failed" } : {}).children(String(count));

export const UnfinishedButton = <Msg>(h: Html.H<Msg>, only: boolean, onToggle: Msg) =>
  Button(h, { variant: only ? "default" : "outline", size: "xs" }).attr("aria-pressed", `${only}`).on("click", onToggle).children("Pending or failed");

export const OrderButton = <Msg>(h: Html.H<Msg>, newestFirst: boolean, onToggle: Msg) =>
  Button(h, { variant: "outline", size: "xs" }).on("click", onToggle).children(newestFirst ? "Newest first" : "Oldest first");

/** For a column that is not shown where the table has too little room for it. What an open row says has it too. */
export const ROOMY = "hidden @2xl:table-cell";
export const WIDE = "hidden @5xl:table-cell";

/** Makes the cells of a row, each with the classes that it has besides. */
export const cellsOf =
  <Msg>(h: Html.H<Msg>) =>
  (...classes: ReadonlyArray<string>) =>
    TableCell(h, { class: cn("text-xs tabular-nums", ...classes) });

/** What a column is called: nothing for the one with the arrow. Its class is that of its cells, where they do not always show. */
type Column = string | { readonly name: string; readonly class: string };

export const HistoryTable = <Row, Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly columns: ReadonlyArray<Column>;
    readonly rows: ReadonlyArray<Row>;
    readonly idOf: (row: Row) => string;
    /** The rows that are open, and what one shows below itself. */
    readonly openIds?: ReadonlyArray<string>;
    readonly detail?: (row: Row) => View.Content<Msg>;
    readonly class?: string;
    /** The cells of a row under `columns`, in a row of their own. */
    readonly row: (row: Row, at: { readonly id: string; readonly open: boolean; readonly index: number }) => View.Content<Msg>;
  },
) =>
  Table(h, { containerClass: cn("@container", opts.class) }).children(
    TableHeader(h).children(
      TableRow(h).children(
        opts.columns
          .map((column) => (typeof column === "string" ? { name: column, class: column === "" ? "w-8" : "" } : column))
          .map(({ name, class: shown }) => TableHead(h, { class: shown }).key(name).children(name)),
      ),
    ),
    TableBody(h).children(
      opts.rows.flatMap((row, index) => {
        const id = opts.idOf(row);
        const open = opts.openIds?.includes(id) ?? false;
        const shown = opts.row(row, { id, open, index });
        if (!open || opts.detail === undefined) return [shown];
        // As wide as the frame and not as the table, so that it is read without scrolling sideways.
        const detail = h.div.class("sticky left-0 w-[100cqw] px-3 py-3 sm:px-4").children(opts.detail(row));
        const below = TableCell(h, { class: "p-0 whitespace-normal" }).attr("colspan", String(opts.columns.length)).children(detail);
        return [shown, TableRow(h, { class: "scroll-mt-9 hover:bg-transparent" }).key(`${id}_detail`).ref(Below.at(id)).children(below)];
      }),
    ),
  );
