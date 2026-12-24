import { Effect, Option, Schema } from "effect";
import { Command, Renderer } from "effect/ui";
import { Html } from "effect/ui/html";
import { Button } from "@wb/components/ui/button";
import { Icon, type IconData } from "@wb/lib/icon";
import { MinusIcon, PlusIcon } from "@wb/lib/icons";
import { type ClassOption, cn } from "@wb/lib/utils";

const NODE_BORDER: Readonly<Record<string, string>> = {
  running: "border-sky-500/60",
  waiting: "border-amber-500/60",
  failed: "border-rose-500/60",
};
const NODE_DOT: Readonly<Record<string, string>> = {
  completed: "bg-emerald-400",
  running: "bg-sky-400 animate-pulse",
  waiting: "bg-amber-400",
  failed: "bg-rose-400",
};

interface GraphNode {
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

/** How large the graph is drawn, between just readable and half as large again. */
export const GraphZoom = <Msg>(h: Html.H<Msg>, opts: { readonly zoomPct: number; readonly onZoomChange: (nextPct: number) => Msg }) => {
  const zoom = (label: string, icon: IconData, pct: number, end: boolean) =>
    Button(h, { variant: "ghost", size: "icon-xs", props: { disabled: end } })
      .attrs({ "aria-label": label, title: label })
      .on("click", () => opts.onZoomChange(pct))
      .children(Icon(h, icon, { class: "size-3.5" }));
  return h.div.class("flex items-center").children(
    zoom("Zoom out", MinusIcon, Math.max(55, opts.zoomPct - 15), opts.zoomPct <= 55),
    zoom("Zoom in", PlusIcon, Math.min(150, opts.zoomPct + 15), opts.zoomPct >= 150),
  );
};

const Node = Html.ref("GraphCanvas.node", "button");

/** Brings a node into view in a graph that is wider than its frame. A graph that was scrolled past stays where it is. */
export const ShowNode = Command.make("GraphCanvas.showNode", { args: { id: Schema.String } }, ({ id }) =>
  Effect.gen(function* () {
    const refs = yield* Renderer.Refs;
    const page = yield* Html.Host;
    const node = yield* refs.lookup(Node.at(id));
    if (Option.isSome(node) && page.measure(node.value).top >= 0) page.scrollIntoView(node.value, { block: "nearest", inline: "center" });
  }),
);

/** A run's graph: its lines, then a button for each node over them. */
export const GraphCanvas = <Msg>(
  h: Html.H<Msg>,
  opts: ClassOption & {
    /** What a screen reader calls it. */
    readonly name: string;
    readonly drawing: GraphDrawing;
    readonly zoomPct: number;
    readonly selectedId: string | null;
    readonly onSelect: (id: string) => Msg;
  },
) => {
  const { nodes, paths, frames = [], width, height } = opts.drawing;
  const scale = opts.zoomPct / 100;
  return h.div.attrs({ role: "group", "aria-label": opts.name }).class(cn("overflow-x-auto rounded-xl border border-border/70 bg-background", opts.class)).children(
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
                .ref(Node.at(node.id))
                .attrs({ type: "button", title: node.id, "data-graph-node": node.id, "aria-pressed": `${opts.selectedId === node.id}` })
                .style({ left: `${node.x}px`, top: `${node.y}px`, width: `${node.w}px`, height: `${node.h}px` })
                .class(
                  cn(
                    "absolute flex flex-col justify-between rounded-lg border bg-card px-2 py-1.5 text-left transition-colors outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring",
                    NODE_BORDER[node.status] ?? "border-input",
                    opts.selectedId === node.id && "bg-accent ring-2 ring-foreground/70 focus-visible:ring-foreground/70",
                  ),
                )
                .on("click", () => opts.onSelect(node.id))
                .children(
                  h.div.class("flex items-center justify-between gap-1.5").children(
                    h.span.class("truncate font-mono text-[11px] font-medium text-foreground").children(node.id),
                    h.span.class(cn("size-2 rounded-full shrink-0", NODE_DOT[node.status] ?? "bg-zinc-500")),
                  ),
                  h.div.class("flex items-center justify-between gap-1 text-[11px] text-muted-foreground tabular-nums").children(
                    h.span.children(node.kind),
                    h.span.children(node.note),
                  ),
                ),
            ),
          ),
      ),
  );
};
