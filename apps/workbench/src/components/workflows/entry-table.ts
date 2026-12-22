import type { RunEntry } from "@tx-agent-kit/sdk/protocol";
import type { Html } from "effect/ui/html";
import { AttemptBadge, StatusBadge } from "@wb/components/shared/status-badge";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/components/ui/table";
import { type EntryActions, EntryDetail, entryKindLabel } from "@wb/components/workflows/entry-detail";
import { currentEntries, entryDurationMs, entryKey, forgottenEntries } from "@wb/domain/run-entries";
import { fmtDuration, fmtShortTime, fmtUsd } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import { ChevronDownIcon, ChevronRightIcon } from "@wb/lib/icons";
import { cn } from "@wb/lib/utils";

const verdict = ({ score, blockers }: RunEntry): string =>
  score === null ? "-" : blockers === null || blockers === 0 ? String(score) : `${score} · ${blockers} blocker${blockers === 1 ? "" : "s"}`;

/** Each agent it asked once, by name, or by instance when it has none, with the model. */
const agentsLine = ({ agents = [] }: RunEntry): string =>
  [...new Set(agents.map(({ agent, instanceId, model }) => [agent ?? instanceId, model ?? "default model"].join(" · ")))].join(", ") || "-";

const COLUMNS = ["", "Entry", "Kind", "Status", "Attempt", "Agent", "Worker", "Duration", "Cost", "Score", "Started"] as const;

/** A run's entries in the order they started. Those it forgot are in a list of their own, closed at first. */
export const EntryTable = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly runId: string;
    readonly entries: ReadonlyArray<RunEntry>;
    readonly unfinishedOnly: boolean;
    readonly newestFirst: boolean;
    readonly expandedIds: ReadonlyArray<string>;
    readonly showForgotten: boolean;
    readonly actions: EntryActions<Msg>;
    readonly onToggleUnfinishedOnly: Msg;
    readonly onToggleSort: Msg;
    readonly onToggleRow: (id: string) => Msg;
    readonly onToggleForgotten: Msg;
  },
) => {
  const current = currentEntries(opts.entries);
  const shown = opts.unfinishedOnly ? current.filter((entry) => entry.status !== "completed") : current;
  const forgotten = forgottenEntries(opts.entries);

  const rows = (entries: ReadonlyArray<RunEntry>) =>
    (opts.newestFirst ? [...entries].reverse() : entries).flatMap((entry) => {
      const id = entryKey(entry);
      const open = opts.expandedIds.includes(id);
      const row = TableRow(h, { class: cn("cursor-pointer", entry.status === "failed" ? "bg-rose-950/15 hover:bg-rose-950/25" : "") })
        .key(id)
        .attrs({ "data-entry": id })
        .on("click", () => opts.onToggleRow(id))
        .children(
          TableCell(h).children(
            h.button
              .attrs({ type: "button", "aria-expanded": open ? "true" : "false", "aria-label": `Details of ${entry.name}` })
              .children(Icon(h, open ? ChevronDownIcon : ChevronRightIcon, { class: "size-3.5 text-muted-foreground" })),
          ),
          TableCell(h, { class: "font-mono text-xs font-medium max-w-[260px] truncate" }).attr("title", entry.name).children(entry.name),
          TableCell(h).children(
            Badge(h, { variant: "outline", class: "font-mono text-[10px]" }).children(entryKindLabel(entry.kind)),
          ),
          TableCell(h).children(StatusBadge(h, entry.status)),
          TableCell(h).children(AttemptBadge(h, entry.attempt)),
          TableCell(h, { class: "font-mono text-xs max-w-[220px] truncate" }).attr("title", agentsLine(entry)).children(agentsLine(entry)),
          TableCell(h, { class: "font-mono text-xs text-muted-foreground" }).children(entry.workerId ?? "-"),
          TableCell(h, { class: "font-mono text-xs" }).children(fmtDuration(entryDurationMs(entry))),
          TableCell(h, { class: "font-mono text-xs" }).children(entry.costMillicents === null ? "-" : fmtUsd(entry.costMillicents)),
          TableCell(h, { class: "font-mono text-xs" }).children(verdict(entry)),
          TableCell(h, { class: "font-mono text-xs text-muted-foreground" }).children(fmtShortTime(entry.startedAt)),
        );
      if (!open) return [row];
      return [
        row,
        TableRow(h, { class: "bg-zinc-950/90 hover:bg-zinc-950/90" })
          .key(`${id}_detail`)
          .children(
            TableCell(h, { class: "p-3 whitespace-normal" })
              .attr("colspan", String(COLUMNS.length))
              .children(EntryDetail(h, { runId: opts.runId, entries: opts.entries, entry, actions: opts.actions })),
          ),
      ];
    });

  const table = (entries: ReadonlyArray<RunEntry>) =>
    Table(h).children(
      TableHeader(h).children(TableRow(h).children(COLUMNS.map((label) => TableHead(h).key(label).children(label)))),
      TableBody(h).children(rows(entries)),
    );

  return h.div.class("space-y-3").children(
    h.div.class("flex flex-wrap items-center justify-end gap-1.5").children(
      Button(h, { variant: opts.unfinishedOnly ? "default" : "outline", size: "xs" })
        .on("click", () => opts.onToggleUnfinishedOnly)
        .children("Pending / Failed"),
      Button(h, { variant: "outline", size: "xs" })
        .on("click", () => opts.onToggleSort)
        .children(opts.newestFirst ? "Newest first" : "Oldest first"),
    ),
    shown.length === 0
      ? h.div.class("rounded-lg border border-border/60 p-6 text-center text-xs text-muted-foreground").children(
          current.length === 0 ? "This run has not started anything yet." : "Every entry so far has completed.",
        )
      : table(shown),
    forgotten.length === 0
      ? null
      : h.div.class("space-y-2 border-t border-border/50 pt-3").children(
          Button(h, { variant: "ghost", size: "xs", class: "text-muted-foreground" })
            .attr("aria-expanded", opts.showForgotten ? "true" : "false")
            .on("click", () => opts.onToggleForgotten)
            .children(
              Icon(h, opts.showForgotten ? ChevronDownIcon : ChevronRightIcon, { class: "size-3.5" }),
              `Forgotten by a rewind or a rerun (${forgotten.length})`,
            ),
          opts.showForgotten ? h.div.class("opacity-70").children(table(forgotten)) : null,
        ),
  );
};
