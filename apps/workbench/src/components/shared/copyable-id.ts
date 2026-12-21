import type { Html } from "effect/ui/html";
import { Icon } from "@wb/lib/icon";
import { CopyIcon } from "@wb/lib/icons";
import { cn } from "@wb/lib/utils";

export const CopyableId = <Msg>(
  h: Html.H<Msg>,
  value: string,
  opts: { readonly label?: string; readonly class?: string; readonly onCopy?: Msg } = {},
) =>
  h.button
    .attr("type", "button")
    .attr("title", `Copy ${value}`)
    .class(
      cn(
        "inline-flex items-center gap-1.5 rounded-md border border-border/70 bg-muted/40 px-2 py-0.5 font-mono text-[11px] text-foreground hover:bg-muted transition-colors max-w-full",
        opts.class,
      ),
    )
    .on("click", () => {
      if (typeof navigator !== "undefined" && navigator.clipboard) {
        void navigator.clipboard.writeText(value);
      }
      return opts.onCopy;
    })
    .children(
      opts.label ? h.span.class("text-muted-foreground font-sans text-[10px] uppercase").children(opts.label) : null,
      h.span.class("truncate max-w-[200px]").children(value),
      Icon(h, CopyIcon, { class: "size-3 shrink-0 opacity-60" }),
    );
