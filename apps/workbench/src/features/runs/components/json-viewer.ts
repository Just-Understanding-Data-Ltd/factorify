import type { Html } from "effect/ui/html";
import { prettyJson } from "@wb/lib/format";
import { cn } from "@wb/lib/utils";

export const JsonViewer = <Msg>(
  h: Html.H<Msg>,
  title: string,
  rawJson: string | null | undefined,
  { tone }: { readonly tone?: "error" | "success" } = {},
) => {
  const toneCls =
    tone === "error"
      ? "border-rose-500/30 bg-rose-950/20 text-rose-200"
      : tone === "success"
        ? "border-emerald-500/30 bg-emerald-950/20 text-emerald-100"
        : "border-border/70 bg-zinc-950/80 text-zinc-200";

  return h.div.class(cn("rounded-lg border p-2.5 space-y-1.5 min-w-0", toneCls)).children(
    h.div.class("text-xs font-medium opacity-75").children(title),
    h.pre.class("overflow-x-auto max-h-56 text-[11px] font-mono leading-relaxed whitespace-pre-wrap break-all").children(
      prettyJson(rawJson),
    ),
  );
};
