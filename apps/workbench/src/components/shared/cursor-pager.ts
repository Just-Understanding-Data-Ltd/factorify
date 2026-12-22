import type { Html } from "effect/ui/html";
import { Button } from "@wb/components/ui/button";
import { Icon } from "@wb/lib/icon";
import { ChevronLeftIcon, ChevronRightIcon } from "@wb/lib/icons";

export const CursorPager = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly shownCount: number;
    readonly totalCount?: number;
    readonly hasPrev: boolean;
    readonly hasNext: boolean;
    readonly onPrev: Msg;
    readonly onNext: Msg;
  },
) =>
  h.div.class("flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-border/60 text-xs text-muted-foreground").children(
    h.span.children(
      opts.totalCount !== undefined
        ? `Showing ${opts.shownCount} of ${opts.totalCount}`
        : `Showing ${opts.shownCount} items`,
    ),
    h.div.class("flex items-center gap-2").children(
      Button(h, { variant: "outline", size: "xs", props: { disabled: !opts.hasPrev } })
        .on("click", () => opts.onPrev)
        .children(Icon(h, ChevronLeftIcon, { class: "size-3.5" }), "Prev"),
      Button(h, { variant: "outline", size: "xs", props: { disabled: !opts.hasNext } })
        .on("click", () => opts.onNext)
        .children("Next", Icon(h, ChevronRightIcon, { class: "size-3.5" })),
    ),
  );
