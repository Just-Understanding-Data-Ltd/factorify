import type { Html } from "effect/ui/html";
import { JsonViewer } from "@wb/components/shared/json-viewer";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import { Input } from "@wb/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/components/ui/table";
import type { FactoryEventRow } from "@wb/domain/types";
import { filterEventsByQuery } from "@wb/domain/workflow-history";
import { fmtShortTime } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import { ChevronDownIcon, ChevronRightIcon, DownloadIcon } from "@wb/lib/icons";

export const EventHistoryTable = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly runId: string;
    readonly events: ReadonlyArray<FactoryEventRow>;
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
      }).attr("placeholder", "Filter event type, stage, actor, or payload..."),
      h.div.class("flex items-center gap-2").children(
        Button(h, { variant: "outline", size: "xs" })
          .on("click", () => opts.onToggleSort)
          .children(opts.sortDesc ? "Newest first" : "Chronological"),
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
      ? h.div.class("rounded-lg border border-border/60 p-6 text-center text-xs text-muted-foreground").children(
          "No raw instrumentation events recorded for this workflow.",
        )
      : Table(h).children(
          TableHeader(h).children(
            TableRow(h).children(
              TableHead(h, { class: "w-8" }).children(""),
              TableHead(h).children("#"),
              TableHead(h).children("Time"),
              TableHead(h).children("Event Type"),
              TableHead(h).children("Stage"),
              TableHead(h).children("Actor"),
            ),
          ),
          TableBody(h).children(
            rows.flatMap((ev, idx) => {
              const open = opts.expandedEventIds.includes(ev.event_id);
              const tr = TableRow(h, { class: "cursor-pointer" })
                .key(ev.event_id)
                .on("click", () => opts.onToggleEvent(ev.event_id))
                .children(
                  TableCell(h).children(
                    Icon(h, open ? ChevronDownIcon : ChevronRightIcon, { class: "size-3.5 text-muted-foreground" }),
                  ),
                  TableCell(h, { class: "font-mono text-xs text-muted-foreground" }).children(String(idx + 1)),
                  TableCell(h, { class: "font-mono text-xs text-muted-foreground" }).children(fmtShortTime(ev.occurred_at)),
                  TableCell(h).children(
                    Badge(h, { variant: "outline", class: "font-mono text-[11px]" }).children(ev.event_type),
                  ),
                  TableCell(h, { class: "font-mono text-xs" }).children(ev.stage_id ?? "-"),
                  TableCell(h, { class: "font-mono text-xs text-muted-foreground" }).children(ev.actor),
                );
              if (!open) return [tr];
              return [
                tr,
                TableRow(h, { class: "bg-zinc-950/90" })
                  .key(`${ev.event_id}_body`)
                  .children(
                    TableCell(h, { class: "p-3" }).attr("colspan", "6").children(
                      JsonViewer(h, `Event ${ev.event_id} (${ev.source})`, ev.payload_json),
                    ),
                  ),
              ];
            }),
          ),
        ),
  );
};
