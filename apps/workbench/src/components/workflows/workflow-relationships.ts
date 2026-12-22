import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { StatusBadge } from "@wb/components/shared/status-badge";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@wb/components/ui/card";
import { Input } from "@wb/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/components/ui/table";
import type { ChildWorkflowNode, WorkflowHierarchyData } from "@wb/domain/types";
import { flattenChildWorkflows } from "@wb/domain/workflow-history";
import { fmtDuration } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import { ChevronDownIcon, ChevronRightIcon, GitBranchIcon, PlusIcon } from "@wb/lib/icons";

const renderChildBranch = <Msg>(
  h: Html.H<Msg>,
  node: ChildWorkflowNode,
  depth: number,
  onOpenWorkflow: (runId: string) => Msg,
): View.Content<Msg> =>
  h.div.key(node.id).class(depth > 0 ? "ml-5 pl-3 border-l border-border/70 space-y-1.5" : "space-y-1.5").children(
    h.div.class("flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-zinc-900/50 px-3 py-2 text-xs hover:border-sky-500/40 transition-colors").children(
      h.div.class("flex flex-wrap items-center gap-2 min-w-0").children(
        Icon(h, GitBranchIcon, { class: "size-3.5 text-violet-400 shrink-0" }),
        StatusBadge(h, node.status),
        h.button
          .attr("type", "button")
          .class("font-mono text-sky-400 hover:underline truncate max-w-[180px]")
          .on("click", () => onOpenWorkflow(node.id))
          .children(node.id),
        h.span.class("text-foreground truncate max-w-[220px]").children(node.title),
        node.parent_stage_id
          ? Badge(h, { variant: "outline", class: "font-mono text-[10px]" }).children(`from: ${node.parent_stage_id}`)
          : null,
      ),
      h.div.class("flex items-center gap-2 text-[11px] font-mono text-muted-foreground").children(
        h.span.children(node.factory_id),
        h.span.children(`stage: ${node.current_stage}`),
        node.children.length > 0
          ? Badge(h, { variant: "secondary", class: "text-[10px]" }).children(`${node.children.length} nested`)
          : null,
      ),
    ),
    node.children.map((ch) => renderChildBranch(h, ch, depth + 1, onOpenWorkflow)),
  );

export const WorkflowRelationshipsPanel = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly data: WorkflowHierarchyData;
    readonly expanded: boolean;
    readonly showSpawnForm: boolean;
    readonly spawnStageId: string;
    readonly spawnTitle: string;
    readonly spawning: boolean;
    readonly onToggleExpand: Msg;
    readonly onToggleSpawnForm: Msg;
    readonly onSpawnStageInput: (val: string) => Msg;
    readonly onSpawnTitleInput: (val: string) => Msg;
    readonly onSubmitSpawn: Msg;
    readonly onOpenWorkflow: (runId: string) => Msg;
  },
) => {
  const { workflowRun } = opts.data;
  const flatChildren = flattenChildWorkflows(opts.data.childrenTree);
  const parentNode = opts.data.breadcrumb.length > 1 ? opts.data.breadcrumb.at(-2) ?? null : null;

  return Card(h, { size: "sm", class: "bg-zinc-950/80 border-border/70" }).children(
    CardHeader(h, { class: "py-2" }).children(
      h.div.class("flex flex-wrap items-center justify-between gap-2").children(
        h.button
          .attr("type", "button")
          .class("flex items-center gap-2 text-left")
          .on("click", () => opts.onToggleExpand)
          .children(
            Icon(h, opts.expanded ? ChevronDownIcon : ChevronRightIcon, { class: "size-4 text-muted-foreground" }),
            CardTitle(h, { class: "text-sm font-medium flex items-center gap-2" }).children(
              "Relationships & Sub-Workflows",
              Badge(h, { variant: "secondary", class: "font-mono text-[10px]" }).children(
                `${flatChildren.length} child`,
              ),
              workflowRun
                ? null
                : Badge(h, { variant: "outline", class: "font-mono text-[10px]" }).children(
                    `${opts.data.activities.length} activities`,
                  ),
            ),
          ),
        // A typed workflow starts its own child runs: nothing in its code would wait for one started here.
        workflowRun
          ? null
          : Button(h, { variant: "outline", size: "xs" })
              .on("click", () => opts.onToggleSpawnForm)
              .children(Icon(h, PlusIcon, { class: "size-3" }), "Spawn Sub-Workflow"),
      ),
    ),
    opts.expanded
      ? CardContent(h, { class: "space-y-3 pt-1" }).children(
          // Optional inline Spawn Sub-Workflow form
          opts.showSpawnForm
            ? h.div.class("rounded-lg border border-border bg-muted/20 p-3 flex flex-wrap items-end gap-2").children(
                h.div.class("space-y-1 flex-1 min-w-[150px]").children(
                  h.label.class("text-[11px] text-muted-foreground").children("Parent Stage ID"),
                  Input(h, {
                    class: "h-8 text-xs font-mono",
                    props: { value: opts.spawnStageId },
                    onUpdate: ({ value }) => opts.onSpawnStageInput(value),
                  }),
                ),
                h.div.class("space-y-1 flex-[2] min-w-[200px]").children(
                  h.label.class("text-[11px] text-muted-foreground").children("Child Sub-Workflow Title"),
                  Input(h, {
                    class: "h-8 text-xs",
                    props: { value: opts.spawnTitle },
                    onUpdate: ({ value }) => opts.onSpawnTitleInput(value),
                  }).attr("placeholder", "e.g. Scene 2 re-render sub-workflow"),
                ),
                Button(h, { size: "sm" })
                  .disabled(opts.spawning || !opts.spawnTitle.trim())
                  .on("click", () => opts.onSubmitSpawn)
                  .children(opts.spawning ? "Spawning..." : "Spawn"),
              )
            : null,

          // Parent Workflow Link (if child)
          parentNode
            ? h.div.class("rounded-lg border border-violet-500/25 bg-violet-950/15 px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs").children(
                h.div.class("flex items-center gap-2").children(
                  Badge(h, { variant: "outline", class: "text-[10px] border-violet-500/40 text-violet-300" }).children("Parent Workflow"),
                  h.button
                    .attr("type", "button")
                    .class("font-mono text-sky-400 hover:underline")
                    .on("click", () => opts.onOpenWorkflow(parentNode.id))
                    .children(parentNode.id),
                  h.span.class("text-muted-foreground").children(parentNode.title),
                ),
                StatusBadge(h, parentNode.status),
              )
            : null,

          // Nested Family Tree + Child Workflows Table (Temporal child-workflows-table.svelte style)
          flatChildren.length === 0
            ? h.div.class("text-xs text-muted-foreground py-2").children(
                workflowRun
                  ? "This run has started no child runs."
                  : "No child sub-workflows spawned for this execution yet. Click Spawn Sub-Workflow to nest a child workflow under any stage.",
              )
            : h.div.class("space-y-3").children(
                h.div.class("space-y-2").children(
                  opts.data.childrenTree.map((ch) => renderChildBranch(h, ch, 0, opts.onOpenWorkflow)),
                ),
                Table(h).children(
                  TableHeader(h).children(
                    TableRow(h).children(
                      TableHead(h).children("Status"),
                      TableHead(h).children("Child Run ID"),
                      TableHead(h).children("Parent Stage"),
                      TableHead(h).children("Factory"),
                      TableHead(h).children("Current Stage"),
                      TableHead(h).children("Duration"),
                    ),
                  ),
                  TableBody(h).children(
                    flatChildren.map((c) =>
                      TableRow(h, { class: "cursor-pointer" })
                        .key(c.id)
                        .on("click", () => opts.onOpenWorkflow(c.id))
                        .children(
                          TableCell(h).children(StatusBadge(h, c.status)),
                          TableCell(h, { class: "font-mono text-xs text-sky-400" }).children(c.id),
                          TableCell(h, { class: "font-mono text-xs" }).children(c.parent_stage_id ?? "-"),
                          TableCell(h, { class: "font-mono text-xs" }).children(c.factory_id),
                          TableCell(h, { class: "font-mono text-xs" }).children(c.current_stage),
                          TableCell(h, { class: "font-mono text-xs text-muted-foreground" }).children(
                            fmtDuration(Math.max(0, Date.parse(c.updated_at) - Date.parse(c.created_at))),
                          ),
                        ),
                    ),
                  ),
                ),
              ),
        )
      : null,
  );
};
