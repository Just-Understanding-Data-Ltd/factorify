import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import type { Words } from "@wb/features/schedules/webhook-words";

/** A sentence in which what another app sends is set in code. */
export const Sentence = <Msg>(h: Html.H<Msg>, words: Words): ReadonlyArray<View.Input<Msg>> =>
  words.map((word) => (typeof word === "string" ? word : h.code.class("rounded bg-muted/60 px-1 py-px font-mono text-xs wrap-anywhere text-foreground").children(word.code)));
