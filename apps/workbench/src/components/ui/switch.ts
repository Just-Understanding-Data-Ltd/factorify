import type { Html } from "effect/ui/html";
import { Switch as SwitchPrimitive } from "effect/ui/kit";

/** Turns one thing on or off, at once. `label` says what, for a screen reader. */
export const Switch = <Msg>(
  h: Html.H<Msg>,
  opts: { readonly label: string; readonly checked: boolean; readonly disabled?: boolean; readonly onToggle: (event: { readonly checked: boolean }) => Msg },
) =>
  SwitchPrimitive(h, {
    props: { checked: opts.checked, disabled: opts.disabled },
    onToggle: opts.onToggle,
    view: (parts) =>
      parts
        .root(
          h.button
            .attr("aria-label", opts.label)
            .class(
              "inline-flex h-5 w-9 shrink-0 items-center rounded-full border border-transparent p-0.5 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background data-checked:bg-emerald-500 data-unchecked:bg-foreground/20 disabled:opacity-50",
            ),
        )
        .children(parts.thumb(h.span.class("block size-4 rounded-full bg-white shadow-sm transition-transform data-checked:translate-x-3.5"))),
  });
