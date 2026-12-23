import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Button } from "@wb/components/ui/button";
import { Chevron } from "@wb/features/runs/components/chevron";

/** A part of a run's page that opens in place, under its name. */
export const FoldingPanel = <Msg, R = never>(
  h: Html.H<Msg>,
  opts: {
    readonly name: string;
    /** How many there are in it. */
    readonly count?: number;
    readonly open: boolean;
    readonly onToggle: Msg;
    /** What stands beside the name while it is open. */
    readonly beside?: View.Input<Msg, R>;
  },
  children: View.Input<Msg, R>,
) =>
  h.section.attr("aria-label", opts.name).class("overflow-hidden rounded-xl border border-border/60").children(
    h.div.class("flex min-h-9 items-center gap-3 px-1.5").children(
      Button(h, { variant: "ghost", size: "xs", class: "aria-expanded:bg-transparent" })
        .attr("aria-expanded", `${opts.open}`)
        .on("click", opts.onToggle)
        .children(
          Chevron(h, opts.open),
          opts.name,
          opts.count === undefined ? null : h.span.class("tabular-nums text-muted-foreground").children(` ${opts.count}`),
        ),
      opts.open ? opts.beside : null,
    ),
    opts.open ? children : null,
  );
