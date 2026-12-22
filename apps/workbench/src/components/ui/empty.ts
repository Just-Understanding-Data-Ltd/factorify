import type { Html } from "effect/ui/html"
import { type ClassOption, cn } from "@wb/lib/utils"

/** An empty state: `Empty(h).children(EmptyHeader(h).children(...), EmptyContent(h).children(...))`. */
export const Empty = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.div
    .class(
      cn(
        "gap-4 rounded-xl border-dashed p-6 flex w-full min-w-0 flex-1 flex-col items-center justify-center text-center text-balance",
        options.class
      )
    )
    .attr("data-slot", "empty")

/** The media, title and description: `EmptyHeader(h).children(EmptyMedia(h), EmptyTitle(h), ...)`. */
export const EmptyHeader = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.div.class(cn("gap-2 flex max-w-sm flex-col items-center", options.class)).attr("data-slot", "empty-header")

/** The empty state's heading: `EmptyTitle(h).children("No Projects Yet")`. */
export const EmptyTitle = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.div.class(cn("text-sm font-medium tracking-tight", options.class)).attr("data-slot", "empty-title")

/** What's missing and what to do: `EmptyDescription(h).children("...")`. */
export const EmptyDescription = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.div
    .class(
      cn(
        "text-sm/relaxed text-muted-foreground [&>a]:underline [&>a]:underline-offset-4 [&>a:hover]:text-primary",
        options.class
      )
    )
    .attr("data-slot", "empty-description")

/** Why one list or table on a page has nothing in it. */
export const EmptyNote = <Msg>(h: Html.H<Msg>, text: string) =>
  h.div.class("rounded-lg border border-border/60 p-6 text-center text-xs text-muted-foreground").children(text)
