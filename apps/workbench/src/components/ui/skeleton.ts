import type { Html } from "effect/ui/html"
import { type ClassOption, cn } from "@wb/lib/utils"

/** A pulsing placeholder while content loads: `Skeleton(h, { class: "h-4 w-[250px]" })`. */
export const Skeleton = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.div.class(cn("bg-muted rounded-md animate-pulse motion-reduce:animate-none", options.class)).attr("data-slot", "skeleton")
