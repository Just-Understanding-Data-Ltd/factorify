import type { Html } from "effect/ui/html";
import { Chevron } from "@wb/features/runs/components/chevron";
import { JsonViewer } from "@wb/features/runs/components/json-viewer";
import { AttemptBadge, StatusBadge } from "@wb/components/shared/status-badge";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import { EmptyNote } from "@wb/components/ui/empty";
import { TableCell, TableRow } from "@wb/components/ui/table";
import { HistoryTable, OrderButton, UnfinishedButton } from "@wb/features/runs/components/history-table";
import type { CompactActivityGroup } from "@wb/features/runs/workflow-history";
import { fmtDuration, fmtShortTime, fmtUsd } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import { BotIcon, GitBranchIcon } from "@wb/lib/icons";

const CATEGORIES: ReadonlyArray<{ readonly id: string; readonly label: string }> = [
  { id: "all", label: "All" },
  { id: "agent", label: "Agent" },
  { id: "activity", label: "Activity" },
  { id: "child_workflow", label: "Child run" },
  { id: "approval", label: "Approval" },
];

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
      ? EmptyNote(h, "No activities match the current filter.")
      : HistoryTable(h, {
          columns: ["", "Activity", "Type", "Status", "Attempts", "Duration", "Started", "Actions"],
          rows: ordered,
          idOf: (g) => g.id,
          openIds: opts.expandedIds,
          row: (g, { id, open }) => {
            const { childRunId } = g;
            const opener = () => TableCell(h, { class: "cursor-pointer" }).on("click", () => opts.onToggleRow(id));
            return TableRow(h, { class: g.status === "failed" || g.status === "timed_out" ? "bg-rose-950/15 hover:bg-rose-950/25" : "" })
              .key(id)
              .children(
                opener().children(Chevron(h, open)),
                opener().children(
                  h.div.class("flex flex-col").children(
                    h.span.class("font-mono text-xs font-medium text-foreground").children(g.name),
                    h.span.class("font-mono text-[10px] text-muted-foreground").children(
                      `${g.stageId}${g.workerId ? ` · ${g.workerId}` : ""}`,
                    ),
                  ),
                ),
                TableCell(h).children(
                  Badge(h, { variant: "outline", class: "font-mono text-[10px]" }).children(g.category),
                ),
                TableCell(h).children(StatusBadge(h, g.status)),
                TableCell(h).children(AttemptBadge(h, g.attempt, g.totalAttempts)),
                TableCell(h, { class: "font-mono text-xs" }).children(fmtDuration(g.durationMs)),
                TableCell(h, { class: "font-mono text-xs text-muted-foreground" }).children(fmtShortTime(g.startedAt)),
                TableCell(h).children(
                  h.div.class("inline-flex items-center gap-1.5").children(
                    childRunId
                      ? Button(h, { variant: "outline", size: "xs" })
                          .on("click", () => opts.onOpenChildWorkflow(childRunId))
                          .children(Icon(h, GitBranchIcon, { class: "size-3" }), "Child Run")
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
              h.div.class("flex flex-wrap items-center gap-3 font-mono text-[11px] text-muted-foreground").children(
                h.span.children(`Step: ${g.stageId}`),
                h.span.children(`Cost: ${fmtUsd(g.costMillicents)}`),
                g.sessionId ? h.span.class("text-sky-300").children(`Session: ${g.sessionId}`) : null,
              ),
              h.div.class("grid grid-cols-1 lg:grid-cols-2 gap-3").children(
                JsonViewer(h, "Input Payload", g.inputJson),
                g.failureJson
                  ? JsonViewer(h, "Failure", g.failureJson, { tone: "error" })
                  : JsonViewer(h, "Result Output", g.outputJson ?? "{}", { tone: "success" }),
              ),
            ),
        }),
  );
};
