import type { Html } from "effect/ui/html";
import { Meter as MeterPrimitive } from "effect/ui/kit";
import { cn, type ClassOption } from "@wb/lib/utils";

/** How much of something there is, as a bar. `label` and `text` say it in words, for a screen reader. No two on a page have the same label. */
export const Meter = <Msg>(
  h: Html.H<Msg>,
  opts: ClassOption & { readonly label: string; readonly percent: number; readonly text?: string; /** The colour of the bar. */ readonly tone?: string },
) =>
  MeterPrimitive(h, {
    key: opts.label,
    props: { value: opts.percent, valueText: opts.text },
    view: (meter) =>
      meter
        .root(h.div.attr("aria-label", opts.label).class(cn("w-full", opts.class)))
        .children(
          meter
            .track(h.div.class("relative h-1.5 w-full overflow-hidden rounded-full bg-foreground/10"))
            .children(meter.indicator(h.div.class(cn("absolute h-full rounded-full transition-[width]", opts.tone ?? "bg-foreground/70")))),
        ),
  });
