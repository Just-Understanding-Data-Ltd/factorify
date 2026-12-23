import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Collapsible } from "effect/ui/kit";
import { fieldHintClass } from "@wb/components/ui/labelled-field";
import { Icon } from "@wb/lib/icon";
import { ChevronRightIcon } from "@wb/lib/icons";
import { cn } from "@wb/lib/utils";

/** A part of a form that most people leave as it is, folded away behind its name and a line that says what is set in it. */
export const Fold = <Msg>(
  h: Html.H<Msg>,
  opts: { readonly label: string; readonly summary: string; readonly open: boolean; readonly onToggle: (event: { readonly open: boolean }) => Msg },
  ...children: ReadonlyArray<View.Input<Msg>>
) =>
  Collapsible(h, {
    key: opts.label,
    props: { open: opts.open },
    onEmit: { Toggled: ({ open }) => opts.onToggle({ open }), Settled: () => undefined },
    view: (fold) =>
      fold.root(h.div.class("border-t border-border/60 pt-3")).children(
        fold
          .trigger(h.button.class("flex w-full items-start gap-2 rounded-lg py-1 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50"))
          .children(
            Icon(h, ChevronRightIcon, { class: cn("mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform", opts.open && "rotate-90") }),
            h.span.class("min-w-0 space-y-0.5").children(
              h.span.class("block text-sm font-medium").children(opts.label),
              opts.open ? null : h.span.class(cn("block", fieldHintClass)).children(opts.summary),
            ),
          ),
        fold.panel(h.div.class("space-y-5 pt-4"))?.children(...children),
      ),
  });
