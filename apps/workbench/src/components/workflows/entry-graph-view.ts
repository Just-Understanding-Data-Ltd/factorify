import type { RunEntry } from "@tx-agent-kit/sdk/protocol";
import type { Html } from "effect/ui/html";
import { StatusBadge } from "@wb/components/shared/status-badge";
import { Badge } from "@wb/components/ui/badge";
import { Card, CardContent } from "@wb/components/ui/card";
import { type EntryActions, EntryDetail, entryKindLabel } from "@wb/components/workflows/entry-detail";
import { GraphCanvas, type GraphDrawing, GraphToolbar } from "@wb/components/workflows/graph-canvas";
import { buildEntryGraph } from "@wb/domain/entry-graph";
import { currentEntries, entryDurationMs, entryInFocus } from "@wb/domain/run-entries";
import { fmtDuration, fmtShortTime } from "@wb/lib/format";

const nodeNote = (entry: RunEntry): string => {
  if (entry.score !== null) return `${entry.score}`;
  if (entry.status === "waiting" && entry.wakeAt !== null) return fmtShortTime(entry.wakeAt);
  const durationMs = entryDurationMs(entry);
  return durationMs === null ? entry.status : fmtDuration(durationMs);
};

export const entryDrawing = (entries: ReadonlyArray<RunEntry>): GraphDrawing => {
  const graph = buildEntryGraph(entries);
  return {
    ...graph,
    nodes: graph.nodes.map(({ entry, ...box }) => ({
      ...box,
      id: entry.name,
      status: entry.status,
      kind: entryKindLabel(entry.kind),
      note: nodeNote(entry),
    })),
  };
};

/** The entries a run has made so far as a graph, and the one picked in it. */
export const EntryGraphView = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly runId: string;
    readonly entries: ReadonlyArray<RunEntry>;
    readonly selectedName: string;
    readonly zoomPct: number;
    readonly note: string;
    readonly actions: EntryActions<Msg>;
    readonly onSelect: (name: string) => Msg;
    readonly onZoomChange: (nextPct: number) => Msg;
    readonly onNoteInput: (value: string) => Msg;
  },
) => {
  const current = currentEntries(opts.entries);
  const selected = current.find((entry) => entry.name === opts.selectedName) ?? entryInFocus(current);
  if (selected === null) {
    return h.div.class("rounded-lg border border-border/60 p-6 text-center text-xs text-muted-foreground").children(
      "This run has not started anything yet. Its graph grows as it goes.",
    );
  }
  return h.div.class("space-y-4").children(
    GraphToolbar(h, {
      hint: "What the run has done so far, left to right. Click an entry to see it or to go back to it.",
      zoomPct: opts.zoomPct,
      onZoomChange: opts.onZoomChange,
    }),
    GraphCanvas(h, {
      drawing: entryDrawing(current),
      zoomPct: opts.zoomPct,
      selectedId: selected.name,
      onSelect: opts.onSelect,
    }),
    Card(h, { size: "sm", class: "bg-zinc-950/90 border-border/70" }).children(
      CardContent(h, { class: "space-y-3" }).children(
        h.div.class("flex flex-wrap items-center gap-2").children(
          h.span.class("font-mono text-sm font-semibold break-all").children(selected.name),
          Badge(h, { variant: "outline", class: "font-mono text-[10px]" }).children(entryKindLabel(selected.kind)),
          StatusBadge(h, selected.status),
        ),
        EntryDetail(h, {
          runId: opts.runId,
          entries: opts.entries,
          entry: selected,
          actions: opts.actions,
          note: { value: opts.note, onInput: opts.onNoteInput },
        }),
      ),
    ),
  );
};
