import { counted } from "@factorify/application/control-plane/schemas";
import type { RunEntry } from "@factorify/sdk/protocol";
import type { Html } from "effect/ui/html";
import { Chevron } from "@wb/features/runs/components/chevron";
import { ProviderLogo } from "@wb/components/shared/provider-logo";
import { StatusBadge } from "@wb/components/shared/status-badge";
import { Button } from "@wb/components/ui/button";
import { EmptyNote } from "@wb/components/ui/empty";
import { TableCell, TableRow } from "@wb/components/ui/table";
import { type EntryActions, EntryDetail } from "@wb/features/runs/components/entry-detail";
import { HistoryRow, HistoryTable, OrderButton, UnfinishedButton } from "@wb/features/runs/components/history-table";
import { currentEntries, entryDurationMs, entryKey, entryKindLabel, forgottenEntries, isUnfinished } from "@wb/lib/run-entries";
import { fmtDuration, fmtShortTime, fmtUsd } from "@wb/lib/format";
import { cn } from "@wb/lib/utils";

const verdict = ({ score, blockers }: RunEntry): string =>
  score === null ? "-" : blockers === null || blockers === 0 ? String(score) : `${score}, ${counted(blockers, "blocker")}`;

/** Each agent it asked once, by name, or by instance when it has none, with the model. */
const agentsAsked = ({ agents = [] }: RunEntry) => [
  ...new Map(
    agents.map(({ agent, instanceId, model }) => {
      const asked = { instanceId, name: agent ?? instanceId, model: model ?? "default model" };
      return [`${asked.name} ${asked.model}`, asked];
    }),
  ).values(),
];

const AgentsAsked = <Msg>(h: Html.H<Msg>, entry: RunEntry) => {
  const asked = agentsAsked(entry);
  return asked.length === 0
    ? "-"
    : h.span
        .class("flex items-center gap-3")
        .attr("title", asked.map(({ name, model }) => `${name} with ${model}`).join(", "))
        .children(
          asked.map(({ instanceId, name, model }) =>
            h.span.key(`${name} ${model}`).class("inline-flex min-w-0 items-center gap-1.5").children(
              ProviderLogo(h, { protocol: instanceId }, { class: "size-3.5" }),
              h.span.class("truncate").children(name),
              h.span.class("truncate text-muted-foreground").children(model),
            ),
          ),
        );
};

/** Not shown where the table has too little room for them. What an open row says has them too. */
const ROOMY = "hidden @2xl:table-cell";
const WIDE = "hidden @5xl:table-cell";

/** A run's entries in the order they started. Those it forgot are in a list of their own, closed at first. */
export const EntryTable = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly runId: string;
    readonly entries: ReadonlyArray<RunEntry>;
    /** The key of the entry that is selected, here or in the graph. */
    readonly selected: string | null;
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
  const shown = opts.unfinishedOnly ? current.filter(isUnfinished) : current;
  const forgotten = forgottenEntries(opts.entries);

  const table = (entries: ReadonlyArray<RunEntry>) =>
    HistoryTable(h, {
      columns: [
        "",
        "Entry",
        { name: "Kind", class: ROOMY },
        "Status",
        { name: "Attempt", class: WIDE },
        { name: "Agent", class: ROOMY },
        { name: "Worker", class: WIDE },
        "Took",
        { name: "Cost", class: ROOMY },
        { name: "Score", class: ROOMY },
        { name: "Started", class: WIDE },
      ],
      rows: opts.newestFirst ? [...entries].reverse() : entries,
      idOf: entryKey,
      openIds: opts.expandedIds,
      row: (entry, { id, open }) => {
        const cell = (extra = "") => TableCell(h, { class: cn("text-xs tabular-nums", extra) });
        return TableRow(h, { class: "scroll-mt-9 cursor-pointer" })
          .key(id)
          .ref(HistoryRow.at(id))
          .attrs({ "data-entry": id, ...(opts.selected === id ? { "data-state": "selected" } : {}) })
          .on("click", () => opts.onToggleRow(id))
          .children(
            cell().children(
              h.button
                .class("flex rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring")
                .attrs({ type: "button", "aria-expanded": `${open}`, "aria-label": `Details of ${entry.name}` })
                .children(Chevron(h, open)),
            ),
            cell("max-w-[44cqw] truncate font-mono font-medium @2xl:max-w-[260px]").attr("title", entry.name).children(entry.name),
            cell(cn(ROOMY, "text-muted-foreground")).children(entryKindLabel(entry.kind)),
            cell().children(StatusBadge(h, entry.status, "font-sans")),
            cell(cn(WIDE, entry.attempt > 1 ? "text-amber-300" : "text-muted-foreground")).children(String(entry.attempt)),
            cell(cn(ROOMY, "max-w-[260px]")).children(AgentsAsked(h, entry)),
            cell(cn(WIDE, "font-mono text-muted-foreground")).children(entry.workerId ?? "-"),
            cell().children(fmtDuration(entryDurationMs(entry))),
            cell(ROOMY).children(entry.costMillicents === null ? "-" : fmtUsd(entry.costMillicents)),
            cell(ROOMY).children(verdict(entry)),
            cell(cn(WIDE, "text-muted-foreground")).children(fmtShortTime(entry.startedAt)),
          );
      },
      detail: (entry) => EntryDetail(h, { runId: opts.runId, entries: opts.entries, entry, actions: opts.actions }),
    });

  return h.div.class("space-y-3").children(
    h.div.class("flex flex-wrap items-center justify-end gap-1.5").children(
      UnfinishedButton(h, opts.unfinishedOnly, opts.onToggleUnfinishedOnly),
      OrderButton(h, opts.newestFirst, opts.onToggleSort),
    ),
    shown.length === 0
      ? EmptyNote(h, current.length === 0 ? "This run has not started anything yet." : "Every entry so far has completed.")
      : table(shown),
    forgotten.length === 0
      ? null
      : h.div.class("space-y-2").children(
          Button(h, { variant: "ghost", size: "xs", class: "text-muted-foreground aria-expanded:bg-transparent" })
            .attr("aria-expanded", `${opts.showForgotten}`)
            .on("click", () => opts.onToggleForgotten)
            .children(Chevron(h, opts.showForgotten), `Forgotten when the run went back or was run again (${forgotten.length})`),
          opts.showForgotten ? h.div.class("opacity-70").children(table(forgotten)) : null,
        ),
  );
};
