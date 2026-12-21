import type { Html } from "effect/ui/html";
import { JsonViewer } from "@wb/components/shared/json-viewer";
import { AttemptBadge, StatusBadge } from "@wb/components/shared/status-badge";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/components/ui/table";
import type { CompactActivityGroup } from "@wb/domain/workflow-history";
import { fmtDuration, fmtShortTime, fmtUsd } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import { BotIcon, ChevronDownIcon, ChevronRightIcon, GitBranchIcon, RotateCcwIcon } from "@wb/lib/icons";
import { cn } from "@wb/lib/utils";

const CATEGORIES: ReadonlyArray<{ readonly id: string; readonly label: string }> = [
  { id: "all", label: "All" },
  { id: "agent", label: "Agent" },
  { id: "activity", label: "Activity" },
  { id: "child_workflow", label: "Sub-Workflow" },
  { id: "approval", label: "Approval" },
];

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
    readonly resuming: boolean;
    readonly onQuickResumeStage: (stageId: string) => Msg;
  },
) => {
  const filtered = opts.groups.filter((g) => {
    if (opts.categoryFilter !== "all" && g.category !== opts.categoryFilter) return false;
    if (opts.failedOnly && !["failed", "timed_out", "scheduled", "running"].includes(g.status)) return false;
    return true;
  });
  const ordered = opts.sortDesc ? [...filtered].reverse() : filtered;

  return h.div.class("space-y-3").children(
    // Temporal-style sticky compact toolbar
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
        Button(h, { variant: opts.failedOnly ? "destructive" : "outline", size: "xs" })
          .on("click", () => opts.onToggleFailedOnly)
          .children("Pending / Failed"),
        Button(h, { variant: "outline", size: "xs" })
          .on("click", () => opts.onToggleSort)
          .children(opts.sortDesc ? "Newest first" : "Oldest first"),
      ),
    ),

    ordered.length === 0
      ? h.div.class("rounded-lg border border-border/60 p-6 text-center text-xs text-muted-foreground").children(
          "No activities match the current filter.",
        )
      : Table(h).children(
          TableHeader(h).children(
            TableRow(h).children(
              TableHead(h, { class: "w-8" }).children(""),
              TableHead(h).children("Activity / Stage"),
              TableHead(h).children("Type"),
              TableHead(h).children("Status"),
              TableHead(h).children("Attempts"),
              TableHead(h).children("Duration"),
              TableHead(h).children("Started"),
              TableHead(h, { class: "text-right" }).children("Actions"),
            ),
          ),
          TableBody(h).children(
            ordered.flatMap((g) => {
              const { childRunId } = g;
              const isOpen = opts.expandedIds.includes(g.id);
              const isFail = g.status === "failed" || g.status === "timed_out";
              const mainRow = TableRow(h, {
                class: cn(isFail ? "bg-rose-950/15 hover:bg-rose-950/25" : ""),
              })
                .key(g.id)
                .children(
                  TableCell(h, { class: "cursor-pointer" }).on("click", () => opts.onToggleRow(g.id)).children(
                    Icon(h, isOpen ? ChevronDownIcon : ChevronRightIcon, { class: "size-3.5 text-muted-foreground" }),
                  ),
                  TableCell(h, { class: "cursor-pointer" }).on("click", () => opts.onToggleRow(g.id)).children(
                    h.div.class("flex flex-col").children(
                      h.span.class("font-mono text-xs font-medium text-foreground").children(g.name),
                      h.span.class("font-mono text-[10px] text-muted-foreground").children(
                        `stage: ${g.stageId}${g.workerId ? ` · ${g.workerId}` : ""}`,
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
                  TableCell(h, { class: "text-right" })
                    .children(
                      h.div.class("inline-flex items-center justify-end gap-1.5").children(
                        childRunId
                          ? Button(h, { variant: "outline", size: "xs" })
                              .on("click", () => opts.onOpenChildWorkflow(childRunId))
                              .children(Icon(h, GitBranchIcon, { class: "size-3" }), "Child Run")
                          : null,
                        g.category === "agent" || g.sessionId
                          ? Button(h, { variant: "secondary", size: "xs" })
                              .on("click", () => opts.onOpenAgent(g.stageId, g.sessionId))
                              .children(Icon(h, BotIcon, { class: "size-3" }), "Agent Thread")
                          : Button(h, { variant: "ghost", size: "xs" })
                              .disabled(opts.resuming)
                              .on("click", () => opts.onQuickResumeStage(g.stageId))
                              .children(Icon(h, RotateCcwIcon, { class: "size-3" }), "Resume"),
                      ),
                    ),
                );

              if (!isOpen) return [mainRow];

              const detailRow = TableRow(h, { class: "bg-zinc-950/90 hover:bg-zinc-950/90" })
                .key(`${g.id}_detail`)
                .children(
                  TableCell(h, { class: "p-3" }).attr("colspan", "8").children(
                    h.div.class("space-y-3").children(
                      h.div.class("flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground").children(
                        h.div.class("flex flex-wrap items-center gap-3 font-mono text-[11px]").children(
                          h.span.children(`Stage: ${g.stageId}`),
                          h.span.children(`Cost: ${fmtUsd(g.costMillicents)}`),
                          g.sessionId ? h.span.class("text-sky-300").children(`Session: ${g.sessionId}`) : null,
                        ),
                        h.div.class("flex items-center gap-2").children(
                          Button(h, { variant: "outline", size: "xs" })
                            .on("click", () => opts.onOpenAgent(g.stageId, g.sessionId))
                            .children(Icon(h, BotIcon, { class: "size-3" }), "Open Multimodal Agent Drawer"),
                          Button(h, { variant: "outline", size: "xs" })
                            .disabled(opts.resuming)
                            .on("click", () => opts.onQuickResumeStage(g.stageId))
                            .children(Icon(h, RotateCcwIcon, { class: "size-3" }), "Reset / Resume from Stage"),
                        ),
                      ),
                      h.div.class("grid grid-cols-1 lg:grid-cols-2 gap-3").children(
                        JsonViewer(h, "Input Payload", g.inputJson),
                        g.failureJson
                          ? JsonViewer(h, "Failure", g.failureJson, { tone: "error" })
                          : JsonViewer(h, "Result Output", g.outputJson ?? "{}", { tone: "success" }),
                      ),
                    ),
                  ),
                );
              return [mainRow, detailRow];
            }),
          ),
        ),
  );
};
