import type { Html } from "effect/ui/html";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import { computeContextUsage, type ContextUsageSummary } from "@wb/domain/context-usage";
import { Icon } from "@wb/lib/icon";
import { LoaderIcon, SparklesIcon } from "@wb/lib/icons";
import { cn } from "@wb/lib/utils";

export { computeContextUsage, type ContextUsageSummary };

const fmtK = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n));

export const T3ContextBar = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly usage: ContextUsageSummary;
    readonly protocol: string;
    readonly compacting: boolean;
    readonly onCompact: Msg;
  },
) => {
  const { usage } = opts;
  const barTone =
    usage.pct >= 85
      ? "bg-rose-500"
      : usage.pct >= 65
        ? "bg-amber-400"
        : "bg-emerald-400/90";

  return h.div
    .class("px-4 py-2 border-b border-border/60 bg-zinc-900/40 flex flex-wrap items-center justify-between gap-2 text-[11px]")
    .attrs({ "data-t3-context-bar": "true" })
    .children(
      h.div.class("flex flex-wrap items-center gap-2.5 min-w-0").children(
        usage.streamingCount > 0
          ? Badge(h, {
              variant: "secondary",
              class: "bg-sky-500/15 text-sky-300 border-sky-500/30 font-mono text-[10px] gap-1",
            }).children(Icon(h, LoaderIcon, { class: "size-3 animate-spin" }), "Streaming live")
          : Badge(h, { variant: "outline", class: "font-mono text-[10px] text-muted-foreground" }).children(
              opts.protocol,
            ),
        h.div.class("flex items-center gap-2").children(
          h.div.class("w-20 h-1.5 rounded-full bg-zinc-800 overflow-hidden").children(
            h.div.class(cn("h-full rounded-full transition-all", barTone)).style({ width: `${Math.max(4, usage.pct)}%` }),
          ),
          h.span.class("font-mono text-muted-foreground").children(
            `${fmtK(usage.usedTokens)} / ${fmtK(usage.maxTokens)} (${usage.pct}%)`,
          ),
        ),
        usage.cachedTokens > 0
          ? h.span.class("font-mono text-[10px] text-emerald-400/80").children(`cached ${fmtK(usage.cachedTokens)}`)
          : null,
        usage.toolUses > 0
          ? h.span.class("font-mono text-[10px] text-muted-foreground").children(`${usage.toolUses} tool calls`)
          : null,
      ),
      Button(h, { variant: "outline", size: "xs", class: "h-6 text-[10px] gap-1", props: { disabled: opts.compacting } })
        .attrs({ "data-t3-compact-btn": "true" })
        .on("click", () => opts.onCompact)
        .children(
          Icon(h, SparklesIcon, { class: "size-3 text-amber-300" }),
          opts.compacting ? "Compacting..." : "Compact Context",
        ),
    );
};
