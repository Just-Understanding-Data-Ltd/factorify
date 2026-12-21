import type { Html } from "effect/ui/html";
import { StatusBadge } from "@wb/components/shared/status-badge";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import { Card, CardContent } from "@wb/components/ui/card";
import { Textarea } from "@wb/components/ui/textarea";
import { buildDagLayout } from "@wb/domain/dag-layout";
import type { WorkflowHierarchyData } from "@wb/domain/types";
import { fmtDuration } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import { BotIcon, MinusIcon, PlusIcon, RotateCcwIcon } from "@wb/lib/icons";
import { cn } from "@wb/lib/utils";

const NODE_BORDER: Readonly<Record<string, string>> = {
  completed: "border-emerald-500/50 bg-emerald-950/20",
  running: "border-sky-500/70 bg-sky-950/30",
  failed: "border-rose-500/70 bg-rose-950/30",
  pending: "border-zinc-700/80 bg-zinc-900/70",
};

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

  const scale = opts.zoomPct / 100;

  return h.div.class("space-y-4").children(
    // Toolbar
    h.div.class("flex flex-wrap items-center justify-between gap-2").children(
      h.div.class("text-xs text-muted-foreground").children(
        "Click any stage node in this workflow run to inspect checkpoints, open its multimodal Agent Thread, or resume from that node.",
      ),
      h.div.class("inline-flex items-center gap-1 rounded-lg border border-border/70 bg-zinc-950 p-1").children(
        Button(h, { variant: "ghost", size: "xs", class: "h-6 px-1.5 text-[10px]" })
          .on("click", () => opts.onZoomChange(85))
          .children("Fit"),
        Button(h, { variant: "ghost", size: "icon-xs" })
          .on("click", () => opts.onZoomChange(Math.max(55, opts.zoomPct - 15)))
          .children(Icon(h, MinusIcon, { class: "size-3" })),
        h.button
          .attr("type", "button")
          .class("px-2 font-mono text-[11px] text-muted-foreground hover:text-foreground")
          .on("click", () => opts.onZoomChange(100))
          .children(`${opts.zoomPct}%`),
        Button(h, { variant: "ghost", size: "icon-xs" })
          .on("click", () => opts.onZoomChange(Math.min(150, opts.zoomPct + 15)))
          .children(Icon(h, PlusIcon, { class: "size-3" })),
      ),
    ),

    // Interactive DAG Canvas
    h.div.class("rounded-xl border border-border/70 bg-[#07070a] overflow-x-auto p-3").children(
      h.div
        .class("relative origin-top-left")
        .style({
          width: `${Math.round(layout.width * scale)}px`,
          height: `${Math.round(layout.height * scale)}px`,
        })
        .children(
          h.div
            .class("relative origin-top-left")
            .style({
              width: `${layout.width}px`,
              height: `${layout.height}px`,
              transform: `scale(${scale})`,
            })
            .children(
              h.svg
                .attrs({
                  width: String(layout.width),
                  height: String(layout.height),
                  viewBox: `0 0 ${layout.width} ${layout.height}`,
                })
                .class("absolute inset-0 pointer-events-none")
                .children(
                  layout.edges.map((edge) =>
                    h.el("path")
                      .key(`${edge.from}->${edge.to}`)
                      .attrs({
                        d: edge.path,
                        fill: "none",
                        stroke: "rgba(161,161,170,0.4)",
                        "stroke-width": "2",
                      }),
                  ),
                ),
              layout.nodes.map((node) => {
                const selected = activeNode?.id === node.id;
                return h.button
                  .key(node.id)
                  .attr("type", "button")
                  .style({
                    left: `${node.x}px`,
                    top: `${node.y}px`,
                    width: `${node.w}px`,
                    height: `${node.h}px`,
                  })
                  .class(
                    cn(
                      "absolute rounded-lg border px-2 py-1.5 text-left transition-all flex flex-col justify-between",
                      NODE_BORDER[node.status] ?? NODE_BORDER["pending"],
                      selected ? "ring-2 ring-sky-400 shadow-lg" : "hover:border-zinc-400/60",
                    ),
                  )
                  .on("click", () => opts.onSelectStage(node.id))
                  .children(
                    h.div.class("flex items-center justify-between gap-1.5").children(
                      h.span.class("font-mono text-[11px] font-semibold text-foreground truncate").children(node.id),
                      h.span.class(cn("size-2 rounded-full shrink-0", node.status === "completed" ? "bg-emerald-400" : node.status === "failed" ? "bg-rose-400" : node.status === "running" ? "bg-sky-400 animate-pulse" : "bg-zinc-500")),
                    ),
                    h.div.class("flex items-center justify-between gap-1 text-[10px] font-mono text-muted-foreground").children(
                      h.span.children(node.kind),
                      h.span.children(
                        node.durationMs !== null
                          ? fmtDuration(node.durationMs)
                          : node.attempts > 0
                            ? `${node.attempts} att`
                            : "idle",
                      ),
                    ),
                  );
              }),
            ),
        ),
    ),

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
