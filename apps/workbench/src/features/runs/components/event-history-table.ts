import type { Html } from "effect/ui/html";
import { Chevron } from "@wb/features/runs/components/chevron";
import { JsonViewer } from "@wb/features/runs/components/json-viewer";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import { EmptyNote } from "@wb/components/ui/empty";
import { Input } from "@wb/components/ui/input";
import { TableCell, TableRow } from "@wb/components/ui/table";
import { HistoryTable, OrderButton } from "@wb/features/runs/components/history-table";
import type { FactoryEventRow } from "@wb/lib/types";
import { filterEventsByQuery } from "@wb/features/runs/workflow-history";
import { fmtShortTime } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import { DownloadIcon } from "@wb/lib/icons";

export const EventHistoryTable = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly runId: string;
    readonly events: ReadonlyArray<FactoryEventRow>;
    /** Whether the run has older events than these. */
    readonly more: boolean;
    readonly search: string;
    readonly sortDesc: boolean;
    readonly expandedEventIds: ReadonlyArray<string>;
    readonly onSearch: (val: string) => Msg;
    readonly onToggleSort: Msg;
    readonly onToggleEvent: (eventId: string) => Msg;
  },
) => {
  const rows = filterEventsByQuery(opts.events, opts.search, opts.sortDesc);

  return h.div.class("space-y-3").children(
    h.div.class("flex flex-wrap items-center justify-between gap-2").children(
      Input(h, {
        class: "h-8 max-w-xs text-xs",
        props: { value: opts.search },
        onUpdate: ({ value }) => opts.onSearch(value),
      }).attr("placeholder", "Filter event type, step, actor, or payload..."),
      h.div.class("flex items-center gap-2").children(
        OrderButton(h, opts.sortDesc, opts.onToggleSort),
        Button(h, { variant: "outline", size: "xs" })
          .on("click", () => {
            if (typeof document !== "undefined") {
              const blob = new Blob([JSON.stringify(opts.events, null, 2)], { type: "application/json" });
              const url = URL.createObjectURL(blob);
              const a = document.createElement("a");
              a.href = url;
              a.download = `${opts.runId}-history.json`;
              a.click();
              URL.revokeObjectURL(url);
            }
            return undefined;
          })
          .children(Icon(h, DownloadIcon, { class: "size-3" }), "Download JSON"),
      ),
    ),

    rows.length === 0
      ? EmptyNote(h, opts.events.length === 0 ? "This run has recorded no events." : "No event matches.")
      : HistoryTable(h, {
          columns: ["", "#", "Time", "Event Type", "Step", "Actor"],
          rows,
          idOf: (event) => event.event_id,
          openIds: opts.expandedEventIds,
          row: (event, { id, open, index }) =>
            TableRow(h, { class: "cursor-pointer" })
              .key(id)
              .on("click", () => opts.onToggleEvent(id))
              .children(
                TableCell(h).children(Chevron(h, open)),
                TableCell(h, { class: "font-mono text-xs text-muted-foreground" }).children(String(index + 1)),
                TableCell(h, { class: "font-mono text-xs text-muted-foreground" }).children(fmtShortTime(event.occurred_at)),
                TableCell(h).children(
                  Badge(h, { variant: "outline", class: "font-mono text-[11px]" }).children(event.event_type),
                ),
                TableCell(h, { class: "font-mono text-xs" }).children(event.stage_id ?? "-"),
                TableCell(h, { class: "font-mono text-xs text-muted-foreground" }).children(event.actor),
              ),
          detail: (event) => JsonViewer(h, `Event ${event.event_id} (${event.source})`, event.payload_json),
        }),
    opts.more && h.p.class("text-xs text-muted-foreground").children(`Only the newest ${opts.events.length} events of this run are listed.`),
  );
};
