import type { Html } from "effect/ui/html";
import { Meter as MeterPrimitive } from "effect/ui/kit";
import { cn, type ClassOption } from "@wb/lib/utils";

/** How much of something there is, as a bar. `label` and `text` say it in words, for a screen reader. */
export const Meter = <Msg>(
  h: Html.H<Msg>,
  opts: ClassOption & {
    /** Its own among the meters of a view. It may be left out when no two have the same label. */
    readonly key?: string | undefined;
    readonly label: string;
    readonly percent: number;
    readonly text?: string;
    /** The colour of the bar. */
    readonly tone?: string;
  },
) =>
  MeterPrimitive(h, {
    key: opts.key ?? opts.label,
    props: { value: opts.percent, valueText: opts.text },
    view: (meter) =>
      meter
        .root(h.div.attr("aria-label", opts.label).class(cn("w-full", opts.class)))
        .children(
          meter
            .track(h.div.class("relative h-1.5 w-full overflow-hidden rounded-full bg-foreground/10"))
            .children(meter.indicator(h.div.class(cn("absolute h-full rounded-full transition-[width] motion-reduce:transition-none", opts.tone ?? "bg-foreground/70")))),
        ),
  });
