import type { Html } from "effect/ui/html";
import { Badge } from "@wb/components/ui/badge";
import type { ContextUsageSummary } from "@wb/features/runs/context-usage";
import { Icon } from "@wb/lib/icon";
import { LoaderIcon } from "@wb/lib/icons";
import { cn } from "@wb/lib/utils";

const fmtK = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n));

export const T3ContextBar = <Msg>(
  h: Html.H<Msg>,
  opts: { readonly usage: ContextUsageSummary; readonly protocol: string },
) => {
  const { usage } = opts;
  const barTone =
    usage.pct >= 85
      ? "bg-rose-500"
      : usage.pct >= 65
        ? "bg-amber-400"
        : "bg-emerald-400/90";

  return h.div
    .class("px-4 py-2 border-b border-border/60 bg-zinc-900/40 flex flex-wrap items-center gap-2.5 text-[11px]")
    .attrs({ "data-t3-context-bar": "true" })
    .children(
      usage.streamingCount > 0
        ? Badge(h, {
            variant: "secondary",
            class: "bg-sky-500/15 text-sky-300 border-sky-500/30 font-mono text-[10px] gap-1",
          }).children(Icon(h, LoaderIcon, { class: "size-3 animate-spin" }), "Streaming live")
        : Badge(h, { variant: "outline", class: "font-mono text-[10px] text-muted-foreground" }).children(opts.protocol),
      usage.usedTokens === null
        ? h.span.class("text-muted-foreground").children("Token usage not reported")
        : h.div.class("flex items-center gap-2").children(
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
    );
};
