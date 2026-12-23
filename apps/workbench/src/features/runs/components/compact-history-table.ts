import type { Html } from "effect/ui/html";
import { JsonViewer } from "@wb/features/runs/components/json-viewer";
import { CopyableId } from "@wb/components/shared/copyable-id";
import { StatusBadge } from "@wb/components/shared/status-badge";
import { Button } from "@wb/components/ui/button";
import { EmptyNote } from "@wb/components/ui/empty";
import { TableCell, TableRow } from "@wb/components/ui/table";
import { HistoryTable, OrderButton, RowArrow, UnfinishedButton } from "@wb/features/runs/components/history-table";
import type { CompactActivityGroup } from "@wb/features/runs/workflow-history";
import { fmtDuration, fmtShortTime, fmtUsd } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import { BotIcon, GitBranchIcon } from "@wb/lib/icons";
import { cn } from "@wb/lib/utils";

const CATEGORIES: ReadonlyArray<{ readonly id: string; readonly label: string }> = [
  { id: "all", label: "All" },
  { id: "agent", label: "Agent" },
  { id: "activity", label: "Activity" },
  { id: "child_workflow", label: "Child run" },
  { id: "approval", label: "Approval" },
];
const kindOf = (category: string): string => CATEGORIES.find(({ id }) => id === category)?.label ?? category;

/** Not shown where the table has too little room for them. */
const ROOMY = "hidden @2xl:table-cell";
const WIDE = "hidden @5xl:table-cell";

/** What a run from before workflows were code did. It is over, so there is nothing to do with it but read. */
export const CompactHistoryTable = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly groups: ReadonlyArray<CompactActivityGroup>;
    readonly categoryFilter: string;
    readonly failedOnly: boolean;
    readonly sortDesc: boolean;
    readonly expandedIds: ReadonlyArray<string>;
    readonly onSetCategory: (cat: string) => Msg;
    readonly onToggleFailedOnly: Msg;
    readonly onToggleSort: Msg;
    readonly onToggleRow: (id: string) => Msg;
    readonly onOpenAgent: (stageId: string, sessionId: string | null) => Msg;
    readonly onOpenChildWorkflow: (runId: string) => Msg;
  },
) => {
  const filtered = opts.groups.filter((g) => {
    if (opts.categoryFilter !== "all" && g.category !== opts.categoryFilter) return false;
    if (opts.failedOnly && !["failed", "timed_out", "scheduled", "running"].includes(g.status)) return false;
    return true;
  });
  const ordered = opts.sortDesc ? [...filtered].reverse() : filtered;
  const cell = (extra = "") => TableCell(h, { class: cn("text-xs tabular-nums", extra) });

  return h.div.class("space-y-3").children(
    h.div.class("flex flex-wrap items-center justify-between gap-2").children(
      h.div.class("flex flex-wrap items-center gap-1.5").children(
        CATEGORIES.map((cat) =>
          Button(h, {
            variant: opts.categoryFilter === cat.id ? "default" : "outline",
            size: "xs",
          })
            .key(cat.id)
            .on("click", () => opts.onSetCategory(cat.id))
            .children(cat.label),
        ),
      ),
      h.div.class("flex flex-wrap items-center gap-1.5").children(
        UnfinishedButton(h, opts.failedOnly, opts.onToggleFailedOnly),
        OrderButton(h, opts.sortDesc, opts.onToggleSort),
      ),
    ),

    ordered.length === 0
      ? EmptyNote(h, opts.groups.length === 0 ? "Nothing is known of what this run did." : "No activity matches.")
      : HistoryTable(h, {
          columns: ["", "Activity", { name: "Kind", class: ROOMY }, "Status", { name: "Attempts", class: WIDE }, { name: "Worker", class: WIDE }, { name: "Took", class: ROOMY }, { name: "Started", class: WIDE }, "Actions"],
          rows: ordered,
          idOf: (g) => g.id,
          openIds: opts.expandedIds,
          row: (g, { id, open }) => {
            const { childRunId } = g;
            const opener = (extra = "") => cell(cn("cursor-pointer", extra)).on("click", () => opts.onToggleRow(id));
            return TableRow(h)
              .key(id)
              .children(
                opener().children(RowArrow(h, open, g.name)),
                opener("max-w-[44cqw] font-mono @2xl:max-w-[260px]").children(
                  h.div.class("truncate font-medium").attr("title", g.name).children(g.name),
                  g.stageId === g.name ? null : h.div.class("truncate text-[11px] text-muted-foreground").children(g.stageId),
                ),
                cell(cn(ROOMY, "text-muted-foreground")).children(kindOf(g.category)),
                cell().children(StatusBadge(h, g.status)),
                cell(cn(WIDE, g.totalAttempts > 1 ? "text-amber-300" : "text-muted-foreground")).children(String(g.totalAttempts)),
                cell(cn(WIDE, "font-mono text-muted-foreground")).children(g.workerId ?? "-"),
                cell(ROOMY).children(g.completedAt === null ? "-" : fmtDuration(g.durationMs)),
                cell(cn(WIDE, "text-muted-foreground")).children(fmtShortTime(g.startedAt)),
                cell().children(
                  h.div.class("inline-flex items-center gap-1.5").children(
                    childRunId
                      ? Button(h, { variant: "outline", size: "xs" })
                          .on("click", () => opts.onOpenChildWorkflow(childRunId))
                          .children(Icon(h, GitBranchIcon, { class: "size-3" }), "Open the child run")
                      : null,
                    g.category === "agent" || g.sessionId
                      ? Button(h, { variant: "secondary", size: "xs" })
                          .on("click", () => opts.onOpenAgent(g.stageId, g.sessionId))
                          .children(Icon(h, BotIcon, { class: "size-3" }), "Agent Thread")
                      : null,
                  ),
                ),
              );
          },
          detail: (g) =>
            h.div.class("space-y-3").children(
              h.div.class("flex flex-wrap items-center gap-x-5 gap-y-1 text-xs").children(
                h.span.class("tabular-nums").children(h.span.class("text-muted-foreground").children("Cost "), fmtUsd(g.costMillicents)),
                g.sessionId ? CopyableId(h, g.sessionId, "Session") : null,
              ),
              h.div.class("grid grid-cols-1 lg:grid-cols-2 gap-3").children(
                JsonViewer(h, "Input", g.inputJson),
                g.failureJson
                  ? JsonViewer(h, "Failure", g.failureJson, { tone: "error" })
                  : JsonViewer(h, "Result", g.outputJson ?? "{}", { tone: "success" }),
              ),
            ),
        }),
  );
};
