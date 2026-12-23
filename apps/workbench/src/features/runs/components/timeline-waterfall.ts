import type { Html } from "effect/ui/html";
import { StatusBadge } from "@wb/components/shared/status-badge";
import { Button } from "@wb/components/ui/button";
import { EmptyNote } from "@wb/components/ui/empty";
import { buildTimelineBars, type TimelineItem } from "@wb/features/runs/workflow-history";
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
        "When each part of the run started and how long it took. Click one to look at it.",
      ),
      Button(h, { variant: opts.collapseIdle ? "default" : "outline", size: "xs" })
        .attr("aria-pressed", `${opts.collapseIdle}`)
        .on("click", () => opts.onToggleCollapseIdle)
        .children("Leave out the gaps"),
    ),
    bars.length === 0
      ? EmptyNote(h, "Nothing has run yet.")
      : h.div.class("rounded-xl border border-border/70 bg-zinc-950/80 divide-y divide-border/50 overflow-hidden").children(
          bars.map(({ item, label, leftPct, widthPct }) =>
            h.button
              .key(item.id)
              .attr("type", "button")
              .class("w-full text-left px-3 py-2.5 hover:bg-muted/30 transition-colors grid grid-cols-1 sm:grid-cols-[220px_1fr_80px] gap-2 items-center")
              .on("click", () => opts.onSelectBar(item.stageId, item.sessionId, item.childRunId))
              .children(
                h.div.class("flex items-center gap-2 min-w-0").children(
                  StatusBadge(h, item.status, "shrink-0"),
                  h.span.class("min-w-0 font-mono text-xs text-foreground wrap-anywhere").children(label),
                ),
                h.div.class("relative h-5 rounded-md bg-zinc-900/90 border border-border/50 overflow-hidden").children(
                  h.div
                    .class(
                      cn(
                        "absolute top-0.5 bottom-0.5 rounded-sm border",
                        BAR_COLOR[item.status] ?? "bg-zinc-500/70 border-zinc-400/50",
                      ),
                    )
                    .style({
                      left: `${leftPct.toFixed(2)}%`,
                      width: `${Math.max(2, widthPct).toFixed(2)}%`,
                    }),
                ),
                h.div.class("text-right text-xs tabular-nums text-muted-foreground").children(item.completedAt === null ? "-" : fmtDuration(item.durationMs)),
              ),
          ),
        ),
  );
};
