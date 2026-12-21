import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Button } from "@wb/components/ui/button";
import { Icon, type IconData } from "@wb/lib/icon";
import { XIcon } from "@wb/lib/icons";
import { cn } from "@wb/lib/utils";

/**
 * Standardized Create / Action Modal across the Factorify Workbench.
 * Backdrop blur, sticky header with icon + subtitle + close X, scrollable bounded body, optional sticky footer.
 */
export const FormModal = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly open: boolean;
    readonly title: string;
    readonly subtitle?: string;
    readonly icon?: IconData;
    readonly dataTestId?: string;
    readonly maxWidthClass?: string;
    readonly onClose: Msg;
    readonly body: View.Content<Msg>;
    readonly footer?: View.Content<Msg>;
  },
) => {
  if (!opts.open) return null;

  return h.div
    .class("fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4")
    .attrs(opts.dataTestId ? { [opts.dataTestId]: "true" } : {})
    .children(
      h.div.class("fixed inset-0 bg-black/70 backdrop-blur-xs").on("click", () => opts.onClose),
      h.div
        .class(
          cn(
            "relative z-10 w-full max-h-[90vh] rounded-xl border border-border bg-[#09090b] shadow-2xl flex flex-col overflow-hidden",
            opts.maxWidthClass ?? "max-w-2xl",
          ),
        )
        .children(
          h.div.class("px-4 py-3 border-b border-border/70 flex items-center justify-between gap-2 bg-zinc-950/90 shrink-0").children(
            h.div.class("flex items-center gap-2 min-w-0").children(
              opts.icon ? Icon(h, opts.icon, { class: "size-4 text-sky-400 shrink-0" }) : null,
              h.div.class("min-w-0").children(
                h.h2.class("text-sm font-semibold text-foreground truncate").children(opts.title),
                opts.subtitle
                  ? h.p.class("text-[11px] text-muted-foreground font-mono truncate").children(opts.subtitle)
                  : null,
              ),
            ),
            Button(h, { variant: "ghost", size: "icon-sm" })
              .attr("aria-label", `Close ${opts.title}`)
              .on("click", () => opts.onClose)
              .children(Icon(h, XIcon, { class: "size-4" })),
          ),
          h.div.class("p-4 overflow-y-auto flex-1 space-y-4").children(opts.body),
          opts.footer
            ? h.div.class("px-4 py-3 border-t border-border/70 bg-zinc-950/80 flex items-center justify-end gap-2 shrink-0").children(
                opts.footer,
              )
            : null,
        ),
    );
};
