import type { Html } from "effect/ui/html";
import { GraphCanvas, GraphToolbar } from "@wb/components/workflows/graph-canvas";
import { StatusBadge } from "@wb/components/shared/status-badge";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import { Card, CardContent } from "@wb/components/ui/card";
import { Textarea } from "@wb/components/ui/textarea";
import { buildDagLayout } from "@wb/domain/dag-layout";
import type { WorkflowHierarchyData } from "@wb/domain/types";
import { fmtDuration } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import { BotIcon, RotateCcwIcon } from "@wb/lib/icons";

export const RunDagGraph = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly data: WorkflowHierarchyData;
    readonly selectedStageId: string;
    readonly zoomPct: number;
    readonly resumeNote: string;
    readonly nodeInputsJson: string;
    readonly resuming: boolean;
    readonly onSelectStage: (stageId: string) => Msg;
    readonly onZoomChange: (nextPct: number) => Msg;
    readonly onResumeNoteInput: (val: string) => Msg;
    readonly onNodeInputsInput: (val: string) => Msg;
    readonly onSubmitResume: (stageId: string) => Msg;
    readonly onOpenAgentDrawer: (stageId: string, sessionId: string | null) => Msg;
  },
) => {
  const layout = buildDagLayout({
    run: opts.data.run,
    stagesJson: opts.data.stagesJson,
    activities: opts.data.activities,
    spans: opts.data.spans,
    journal: opts.data.journal,
    sessions: opts.data.sessions,
  });

  const activeNode =
    layout.nodes.find((n) => n.id === opts.selectedStageId) ??
    layout.nodes.find((n) => n.id === opts.data.run.current_stage) ??
    layout.nodes[0] ??
    null;

  return h.div.class("space-y-4").children(
    GraphToolbar(h, {
      hint: "Click any stage node in this workflow run to inspect checkpoints, open its multimodal Agent Thread, or resume from that node.",
      zoomPct: opts.zoomPct,
      onZoomChange: opts.onZoomChange,
    }),
    GraphCanvas(h, {
      drawing: {
        nodes: layout.nodes.map((node) => ({
          ...node,
          note: node.durationMs !== null ? fmtDuration(node.durationMs) : node.attempts > 0 ? `${node.attempts} att` : "idle",
        })),
        paths: layout.edges.map((edge) => edge.path),
        width: layout.width,
        height: layout.height,
      },
      zoomPct: opts.zoomPct,
      selectedId: activeNode?.id ?? null,
      onSelect: opts.onSelectStage,
    }),

    // Selected Stage Inspector & Actions
    activeNode
      ? Card(h, { size: "sm", class: "bg-zinc-950/90 border-border/70" }).children(
          CardContent(h, { class: "space-y-3" }).children(
            h.div.class("flex flex-wrap items-center justify-between gap-2").children(
              h.div.class("flex flex-wrap items-center gap-2").children(
                h.span.class("font-mono text-sm font-semibold").children(activeNode.id),
                Badge(h, { variant: "outline", class: "font-mono text-[10px]" }).children(activeNode.kind),
                StatusBadge(h, activeNode.status),
                activeNode.sessionId
                  ? Badge(h, { variant: "secondary", class: "font-mono text-[10px]" }).children(
                      `session: ${activeNode.sessionId}`,
                    )
                  : null,
              ),
              Button(h, { variant: "default", size: "xs" })
                .on("click", () => opts.onOpenAgentDrawer(activeNode.id, activeNode.sessionId))
                .children(Icon(h, BotIcon, { class: "size-3.5" }), "Open T3 Agent Thread (Chat + Media)"),
            ),
            h.div.class("grid grid-cols-1 md:grid-cols-2 gap-3").children(
              h.div.class("space-y-1").children(
                h.label.class("text-[11px] text-muted-foreground").children("Stage Steering Note"),
                Textarea(h, {
                  class: "min-h-[72px] text-xs",
                  props: { value: opts.resumeNote },
                  onUpdate: ({ value }) => opts.onResumeNoteInput(value),
                }).attr("placeholder", "Optional note or instruction when resuming this stage..."),
              ),
              h.div.class("space-y-1").children(
                h.label.class("text-[11px] text-muted-foreground").children("Node Input Override JSON (optional)"),
                Textarea(h, {
                  class: "min-h-[72px] font-mono text-xs",
                  props: { value: opts.nodeInputsJson },
                  onUpdate: ({ value }) => opts.onNodeInputsInput(value),
                }).attr("placeholder", '{"temperature": 0.4, "voice": "..."}'),
              ),
            ),
            h.div.class("flex flex-wrap items-center justify-end gap-2").children(
              Button(h, { variant: "outline", size: "sm" })
                .disabled(opts.resuming)
                .on("click", () => opts.onSubmitResume(activeNode.id))
                .children(
                  Icon(h, RotateCcwIcon, { class: "size-3.5" }),
                  opts.resuming ? "Queueing Resume..." : `Resume / Rewind from "${activeNode.id}"`,
                ),
            ),
          ),
        )
      : null,
  );
};
