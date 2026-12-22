import type { Html } from "effect/ui/html";
import { StatusBadge } from "@wb/components/shared/status-badge";
import { Button } from "@wb/components/ui/button";
import { buildTimelineBars, type TimelineItem } from "@wb/domain/workflow-history";
import { fmtDuration } from "@wb/lib/format";
import { cn } from "@wb/lib/utils";

const BAR_COLOR: Readonly<Record<string, string>> = {
  completed: "bg-emerald-500/80 border-emerald-400/70",
  passed: "bg-emerald-500/80 border-emerald-400/70",
  running: "bg-sky-500/80 border-sky-400/70 animate-pulse",
  scheduled: "bg-sky-500/50 border-sky-400/50",
  waiting: "bg-amber-500/60 border-amber-400/60",
  failed: "bg-rose-500/85 border-rose-400/70",
  timed_out: "bg-rose-500/85 border-rose-400/70",
};

export const TimelineWaterfall = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly groups: ReadonlyArray<TimelineItem>;
    readonly collapseIdle: boolean;
    readonly onToggleCollapseIdle: Msg;
    readonly onSelectBar: (stageId: string, sessionId: string | null, childRunId: string | null) => Msg;
  },
) => {
  const bars = buildTimelineBars(opts.groups, opts.collapseIdle);

  return h.div.class("space-y-3").children(
    h.div.class("flex flex-wrap items-center justify-between gap-2").children(
      h.div.class("text-xs text-muted-foreground").children(
        "Execution waterfall across activities & sub-workflows. Click any bar to inspect or steer.",
      ),
      Button(h, { variant: opts.collapseIdle ? "default" : "outline", size: "xs" })
        .on("click", () => opts.onToggleCollapseIdle)
        .children(opts.collapseIdle ? "Idle Time Collapsed" : "Collapse Idle Time"),
    ),
    bars.length === 0
      ? h.div.class("rounded-lg border border-border/60 p-6 text-center text-xs text-muted-foreground").children(
          "No timed activities recorded yet.",
        )
      : h.div.class("rounded-xl border border-border/70 bg-zinc-950/80 divide-y divide-border/50 overflow-hidden").children(
          bars.map((bar) =>
            h.button
              .key(bar.id)
              .attr("type", "button")
              .class("w-full text-left px-3 py-2.5 hover:bg-muted/30 transition-colors grid grid-cols-1 sm:grid-cols-[220px_1fr_80px] gap-2 items-center")
              .on("click", () => opts.onSelectBar(bar.stageId, bar.sessionId, bar.childRunId))
              .children(
                h.div.class("flex items-center gap-2 min-w-0").children(
                  StatusBadge(h, bar.status, "shrink-0"),
                  h.span.class("font-mono text-xs truncate text-foreground").children(bar.label),
                ),
                h.div.class("relative h-5 rounded-md bg-zinc-900/90 border border-border/50 overflow-hidden").children(
                  h.div
                    .class(
                      cn(
                        "absolute top-0.5 bottom-0.5 rounded-sm border",
                        BAR_COLOR[bar.status] ?? "bg-zinc-500/70 border-zinc-400/50",
                      ),
                    )
                    .style({
                      left: `${bar.leftPct.toFixed(2)}%`,
                      width: `${Math.max(2, bar.widthPct).toFixed(2)}%`,
                    }),
                ),
                h.div.class("font-mono text-xs text-right text-muted-foreground").children(fmtDuration(bar.durationMs)),
              ),
          ),
        ),
  );
};
