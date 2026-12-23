import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Icon } from "@wb/lib/icon";
import { ChevronRightIcon } from "@wb/lib/icons";
import { type ClassOption, cn } from "@wb/lib/utils";

/** What few people look for, folded away under a few words that say what it is. The browser keeps whether it is open. */
export const Folded = <Msg>(h: Html.H<Msg>, { class: className, words }: ClassOption & { readonly words: string }, ...content: ReadonlyArray<View.Input<Msg>>) =>
  h.details.class(cn("group/folded text-xs text-muted-foreground", className)).children(
    h.summary
      .class("flex w-fit cursor-pointer list-none items-center gap-1 rounded-sm outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden")
      .children(Icon(h, ChevronRightIcon, { class: "size-3.5 shrink-0 transition-transform group-open/folded:rotate-90" }), words),
    ...content,
  );
