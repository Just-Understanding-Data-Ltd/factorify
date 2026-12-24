import type { Html } from "effect/ui/html"
import { type ClassOption, cn } from "@wb/lib/utils"

const VARIANTS = {
  secondary: "bg-secondary text-secondary-foreground",
  outline: "border-border text-foreground"
} as const

/** A small label: `Badge(h, { variant: "secondary" }).children("New")`. */
export const Badge = <Msg>(h: Html.H<Msg>, options: ClassOption & { readonly variant: keyof typeof VARIANTS }) =>
  h.span
    .class(
      cn(
        "h-5 gap-1 rounded-4xl border border-transparent px-2 py-0.5 text-xs font-medium transition-all [&>svg]:size-3! inline-flex w-fit shrink-0 items-center justify-center overflow-hidden whitespace-nowrap [&>svg]:pointer-events-none",
        VARIANTS[options.variant],
        options.class
      )
    )
    .attr("data-slot", "badge")
