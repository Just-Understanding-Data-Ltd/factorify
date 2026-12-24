import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"

/** Where a page would show things and has none: what is missing, why that is, and what to do about it. */
export const Empty = <Msg>(
  h: Html.H<Msg>,
  { action, text, title }: { readonly title: string; readonly text?: string | undefined; readonly action?: View.Input<Msg> }
) =>
  h.div
    .class("flex w-full min-w-0 flex-1 flex-col items-center justify-center gap-4 rounded-xl border border-dashed border-border/60 px-6 py-10 text-center text-balance")
    .attr("data-slot", "empty")
    .children(
      h.div.class("flex max-w-sm flex-col items-center gap-2").children(
        h.div.class("text-sm font-medium tracking-tight").children(title),
        text ? h.div.class("text-sm/relaxed text-muted-foreground").children(text) : null
      ),
      action
    )

/** Why one list or table on a page has nothing in it. */
export const EmptyNote = <Msg>(h: Html.H<Msg>, text: string) =>
  h.div.class("rounded-lg border border-border/60 p-6 text-center text-xs text-muted-foreground").children(text)
