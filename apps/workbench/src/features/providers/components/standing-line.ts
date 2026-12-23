/** How a provider stands, in words, with a mark before them only where something is to be done or under way. */
import type { Html } from "effect/ui/html";
import type { Standing } from "@wb/features/providers/standing";
import { Icon } from "@wb/lib/icon";
import { Loader2Icon } from "@wb/lib/icons";
import { type ClassOption, cn } from "@wb/lib/utils";

const DOTS: Partial<Record<Standing["state"], string>> = { "needs-you": "bg-amber-400", failed: "bg-red-500" };

export const StandingLine = <Msg>(h: Html.H<Msg>, { text, state }: Standing, options: ClassOption = {}) => {
  const dot = DOTS[state];
  return h.span.class(cn("flex items-baseline gap-1.5 text-xs leading-normal text-muted-foreground", options.class)).children(
    dot ? h.span.attr("aria-hidden", "true").class(cn("size-1.5 shrink-0 -translate-y-px rounded-full", dot)) : null,
    state === "busy" ? Icon(h, Loader2Icon, { class: "size-3 shrink-0 translate-y-0.5 animate-spin" }) : null,
    h.span.class("line-clamp-2 min-w-0 [overflow-wrap:anywhere]").children(text),
  );
};
