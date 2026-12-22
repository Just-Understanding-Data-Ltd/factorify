import type { Html } from "effect/ui/html";
import { Button } from "@wb/components/ui/button";
import { Icon } from "@wb/lib/icon";
import { MinusIcon, PlusIcon } from "@wb/lib/icons";
import { cn } from "@wb/lib/utils";

const NODE_BORDER: Readonly<Record<string, string>> = {
  completed: "border-emerald-500/50 bg-emerald-950/20",
  running: "border-sky-500/70 bg-sky-950/30",
  waiting: "border-amber-500/60 bg-amber-950/20",
  failed: "border-rose-500/70 bg-rose-950/30",
};
const NODE_DOT: Readonly<Record<string, string>> = {
  completed: "bg-emerald-400",
  running: "bg-sky-400 animate-pulse",
  waiting: "bg-amber-400",
  failed: "bg-rose-400",
};

export interface GraphNode {
  readonly id: string;
  readonly status: string;
  /** The second line: what it is on the left, how it went on the right. */
  readonly kind: string;
  readonly note: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface GraphDrawing {
  readonly nodes: ReadonlyArray<GraphNode>;
  readonly paths: ReadonlyArray<string>;
  readonly frames?: ReadonlyArray<{ readonly x: number; readonly y: number; readonly w: number; readonly h: number }>;
  readonly width: number;
  readonly height: number;
}

/** What to do with the graph, and how large to draw it. */
export const GraphToolbar = <Msg>(
  h: Html.H<Msg>,
  opts: { readonly hint: string; readonly zoomPct: number; readonly onZoomChange: (nextPct: number) => Msg },
) =>
  h.div.class("flex flex-wrap items-center justify-between gap-2").children(
    h.div.class("text-xs text-muted-foreground").children(opts.hint),
    h.div.class("inline-flex items-center gap-1 rounded-lg border border-border/70 bg-zinc-950 p-1").children(
      Button(h, { variant: "ghost", size: "xs", class: "h-6 px-1.5 text-[10px]" })
        .on("click", () => opts.onZoomChange(85))
        .children("Fit"),
      Button(h, { variant: "ghost", size: "icon-xs" })
        .attr("aria-label", "Zoom out")
        .on("click", () => opts.onZoomChange(Math.max(55, opts.zoomPct - 15)))
        .children(Icon(h, MinusIcon, { class: "size-3" })),
      h.button
        .attr("type", "button")
        .class("px-2 font-mono text-[11px] text-muted-foreground hover:text-foreground")
        .on("click", () => opts.onZoomChange(100))
        .children(`${opts.zoomPct}%`),
      Button(h, { variant: "ghost", size: "icon-xs" })
        .attr("aria-label", "Zoom in")
        .on("click", () => opts.onZoomChange(Math.min(150, opts.zoomPct + 15)))
        .children(Icon(h, PlusIcon, { class: "size-3" })),
    ),
  );

/** A run's graph: its lines, then a button for each node over them. */
export const GraphCanvas = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly drawing: GraphDrawing;
    readonly zoomPct: number;
    readonly selectedId: string | null;
    readonly onSelect: (id: string) => Msg;
  },
) => {
  const { nodes, paths, frames = [], width, height } = opts.drawing;
  const scale = opts.zoomPct / 100;
  return h.div.class("rounded-xl border border-border/70 bg-[#07070a] overflow-x-auto p-3").children(
    h.div
      .class("relative origin-top-left")
      .style({ width: `${Math.round(width * scale)}px`, height: `${Math.round(height * scale)}px` })
      .children(
        h.div
          .class("relative origin-top-left")
          .style({ width: `${width}px`, height: `${height}px`, transform: `scale(${scale})` })
          .children(
            frames.map((frame) =>
              h.div
                .key(`${frame.x},${frame.y}`)
                .class("absolute rounded-xl border border-dashed border-border/70")
                .style({ left: `${frame.x}px`, top: `${frame.y}px`, width: `${frame.w}px`, height: `${frame.h}px` }),
            ),
            h.svg
              .attrs({ width: String(width), height: String(height), viewBox: `0 0 ${width} ${height}` })
              .class("absolute inset-0 pointer-events-none")
              .children(
                paths.map((path) =>
                  h.el("path").key(path).attrs({ d: path, fill: "none", stroke: "rgba(161,161,170,0.4)", "stroke-width": "2" }),
                ),
              ),
            nodes.map((node) =>
              h.button
                .key(node.id)
                .attrs({ type: "button", title: node.id, "data-graph-node": node.id })
                .style({ left: `${node.x}px`, top: `${node.y}px`, width: `${node.w}px`, height: `${node.h}px` })
                .class(
                  cn(
                    "absolute rounded-lg border px-2 py-1.5 text-left transition-all flex flex-col justify-between",
                    NODE_BORDER[node.status] ?? "border-zinc-700/80 bg-zinc-900/70",
                    opts.selectedId === node.id ? "ring-2 ring-sky-400 shadow-lg" : "hover:border-zinc-400/60",
                  ),
                )
                .on("click", () => opts.onSelect(node.id))
                .children(
                  h.div.class("flex items-center justify-between gap-1.5").children(
                    h.span.class("font-mono text-[11px] font-semibold text-foreground truncate").children(node.id),
                    h.span.class(cn("size-2 rounded-full shrink-0", NODE_DOT[node.status] ?? "bg-zinc-500")),
                  ),
                  h.div.class("flex items-center justify-between gap-1 text-[10px] font-mono text-muted-foreground").children(
                    h.span.children(node.kind),
                    h.span.children(node.note),
                  ),
                ),
            ),
          ),
      ),
  );
};
