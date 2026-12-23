import type { Html } from "effect/ui/html";
import { Icon } from "@wb/lib/icon";
import { AlertCircleIcon } from "@wb/lib/icons";

/** What to look into, under the thing that it is about. */
export const caution = <Msg>(h: Html.H<Msg>, words: string) =>
  h.p.class("flex items-start gap-1.5 text-xs leading-relaxed text-amber-200").children(
    Icon(h, AlertCircleIcon, { class: "mt-0.5 size-3.5 shrink-0" }),
    h.span.class("min-w-0 break-words").children(words),
  );
