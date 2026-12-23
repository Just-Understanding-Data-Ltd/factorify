/** What the lists of a run's page share: their buttons, and a table whose rows open. */
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Button } from "@wb/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/components/ui/table";

export const UnfinishedButton = <Msg>(h: Html.H<Msg>, only: boolean, onToggle: Msg) =>
  Button(h, { variant: only ? "default" : "outline", size: "xs" }).on("click", onToggle).children("Pending / Failed");

export const OrderButton = <Msg>(h: Html.H<Msg>, newestFirst: boolean, onToggle: Msg) =>
  Button(h, { variant: "outline", size: "xs" }).on("click", onToggle).children(newestFirst ? "Newest first" : "Oldest first");

export const HistoryTable = <Row, Msg>(
  h: Html.H<Msg>,
  opts: {
    /** What each column is called: nothing for the one with the arrow. */
    readonly columns: ReadonlyArray<string>;
    readonly rows: ReadonlyArray<Row>;
    readonly idOf: (row: Row) => string;
    readonly openIds: ReadonlyArray<string>;
    /** The cells of a row under `columns`, in a row of their own. */
    readonly row: (row: Row, at: { readonly id: string; readonly open: boolean; readonly index: number }) => View.Content<Msg>;
    /** What an open row shows below itself. */
    readonly detail: (row: Row) => View.Content<Msg>;
  },
) =>
  Table(h).children(
    TableHeader(h).children(TableRow(h).children(opts.columns.map((name) => TableHead(h, { class: name === "" ? "w-8" : "" }).key(name).children(name)))),
    TableBody(h).children(
      opts.rows.flatMap((row, index) => {
        const id = opts.idOf(row);
        const open = opts.openIds.includes(id);
        const shown = opts.row(row, { id, open, index });
        if (!open) return [shown];
        const below = TableCell(h, { class: "p-3 whitespace-normal" }).attr("colspan", String(opts.columns.length)).children(opts.detail(row));
        return [shown, TableRow(h, { class: "bg-zinc-950/90 hover:bg-zinc-950/90" }).key(`${id}_detail`).children(below)];
      }),
    ),
  );
