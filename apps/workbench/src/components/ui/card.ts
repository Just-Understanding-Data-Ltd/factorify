import type { Html } from "effect/ui/html"
import { type ClassOption, cn } from "@wb/lib/utils"

/**
 * A bordered surface: `Card(h).children(CardHeader(h).children(...), CardContent(h).children(...))`.
 * `size: "sm"` tightens its spacing.
 */
export const Card = <Msg>(
  h: Html.H<Msg>,
  options: ClassOption & { readonly size?: "default" | "sm" | undefined } = {}
) =>
  h.div
    .class(cn("ring-foreground/10 bg-card text-card-foreground gap-(--card-spacing) overflow-hidden rounded-xl py-(--card-spacing) text-sm ring-1 [--card-spacing:--spacing(4)] data-[size=sm]:[--card-spacing:--spacing(3)] group/card flex flex-col", options.class))
    .attrs({ "data-slot": "card", "data-size": options.size ?? "default" })

/** The title and description: `CardHeader(h).children(CardTitle(h).children("Title"), ...)`. */
export const CardHeader = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.div
    .class(
      cn(
        "gap-1 rounded-t-xl px-(--card-spacing) grid auto-rows-min items-start has-data-[slot=card-description]:grid-rows-[auto_auto]",
        options.class
      )
    )
    .attr("data-slot", "card-header")

/** The card's title: `CardTitle(h).children("Login to your account")`. */
export const CardTitle = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.div.class(cn("text-base leading-snug font-medium group-data-[size=sm]/card:text-sm", options.class)).attr("data-slot", "card-title")

/** Muted text below the title: `CardDescription(h).children("...")`. */
export const CardDescription = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.div.class(cn("text-muted-foreground text-sm", options.class)).attr("data-slot", "card-description")

/** The card's body: `CardContent(h).children(...)`. */
export const CardContent = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.div.class(cn("px-(--card-spacing)", options.class)).attr("data-slot", "card-content")
