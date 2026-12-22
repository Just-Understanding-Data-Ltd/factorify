import type { Html } from "effect/ui/html";
import { Badge } from "@wb/components/ui/badge";
import { Card, CardContent } from "@wb/components/ui/card";
import { currentStep, floorCounts } from "@wb/domain/run-status";
import type { RunRow } from "@wb/domain/types";
import { cn } from "@wb/lib/utils";

const TILE_STYLE: Readonly<Record<string, string>> = {
  queued: "bg-sky-500/25 border-sky-400/50 hover:bg-sky-500/40",
  running: "bg-indigo-500/40 border-indigo-400 animate-pulse hover:bg-indigo-500/55",
  "waiting-human-review": "bg-amber-500/35 border-amber-400/70 hover:bg-amber-500/50",
  passed: "bg-emerald-500/30 border-emerald-500/50 hover:bg-emerald-500/45",
  failed: "bg-rose-500/35 border-rose-500/60 hover:bg-rose-500/50",
};

/**
 * Compact Warp-inspired "Factory Floor" live run tile grid for the Dashboard.
 * Every tile represents a workflow run colored by live state; clicking jumps straight to /workflows/:runId.
 */
export const FactoryFloorGrid = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly runs: ReadonlyArray<RunRow>;
    readonly totalRuns: number;
    readonly onSelectRun: (runId: string) => Msg;
    readonly onViewAll: Msg;
  },
) => {
  const tiles = opts.runs.slice(0, 64);
  const counts = floorCounts(opts.runs);

  return Card(h, { size: "sm", class: "bg-zinc-950/90 border-border/70" }).children(
    CardContent(h, { class: "space-y-2.5" }).children(
      h.div.class("flex flex-wrap items-center justify-between gap-2").children(
        h.div.class("flex flex-wrap items-center gap-2").children(
          h.span.class("text-xs font-semibold tracking-tight text-foreground").children("Factory Floor"),
          Badge(h, { variant: "outline", class: "font-mono text-[10px]" }).children(`${opts.totalRuns} runs`),
          h.div.class("flex flex-wrap items-center gap-2.5 text-[11px] font-mono text-muted-foreground ml-1").children(
            h.span.class("inline-flex items-center gap-1").children(
              h.span.class("size-2 rounded-xs bg-sky-400"),
              `${counts.queued} queued`,
            ),
            h.span.class("inline-flex items-center gap-1").children(
              h.span.class("size-2 rounded-xs bg-indigo-400"),
              `${counts.running} working`,
            ),
            h.span.class("inline-flex items-center gap-1").children(
              h.span.class("size-2 rounded-xs bg-amber-400"),
              `${counts.waiting} waiting`,
            ),
            h.span.class("inline-flex items-center gap-1").children(
              h.span.class("size-2 rounded-xs bg-emerald-400"),
              `${counts.shipped} shipped`,
            ),
            counts.failed > 0
              ? h.span.class("inline-flex items-center gap-1 text-rose-300").children(
                  h.span.class("size-2 rounded-xs bg-rose-400"),
                  `${counts.failed} failed`,
                )
              : null,
          ),
        ),
        h.button
          .attr("type", "button")
          .class("text-[11px] font-mono text-sky-400 hover:underline")
          .on("click", () => opts.onViewAll)
          .children("View Runs ->"),
      ),

      tiles.length === 0
        ? h.div.class("text-xs text-muted-foreground py-2").children("No runs on the factory floor yet.")
        : h.div
            .class("grid grid-cols-8 sm:grid-cols-16 lg:grid-cols-24 xl:grid-cols-32 gap-1")
            .attrs({ "data-factory-floor": "true" })
            .children(
              tiles.map((r) => {
                const step = currentStep(r);
                return h.button
                  .key(r.id)
                  .attr("type", "button")
                  .attr(
                    "title",
                    `${r.title || r.id} [${r.status}]${step === null ? "" : ` · step: ${step}`}${r.rubric_score !== null ? ` · score: ${r.rubric_score.toFixed(1)}` : ""}`,
                  )
                  .class(
                    cn(
                      "h-5 rounded-[3px] border transition-colors cursor-pointer",
                      TILE_STYLE[r.status] ?? "bg-zinc-800 border-zinc-700 hover:bg-zinc-700",
                    ),
                  )
                  .on("click", () => opts.onSelectRun(r.id));
              }),
            ),
    ),
  );
};
