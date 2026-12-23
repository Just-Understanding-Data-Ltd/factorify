import type { Html } from "effect/ui/html";
import { Button } from "@wb/components/ui/button";
import { Icon } from "@wb/lib/icon";
import { CopyIcon } from "@wb/lib/icons";
import { cn, copyText } from "@wb/lib/utils";

const copies = <Msg>(h: Html.H<Msg>, value: string) =>
  h.button
    .attrs({ type: "button", title: `Copy ${value}` })
    .class(
      "inline-flex max-w-full items-center gap-1.5 rounded-md text-left text-[11px] text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
    )
    .on("click", () => copyText(value));
const mark = <Msg>(h: Html.H<Msg>) => Icon(h, CopyIcon, { class: "size-3 shrink-0 opacity-60" });

/** An id that a click copies, quiet beside what it is the id of. */
export const CopyableId = <Msg>(h: Html.H<Msg>, value: string, label?: string) =>
  copies(h, value).children(
    label ? h.span.class("shrink-0").children(label) : null,
    h.span.class("min-w-0 font-mono wrap-anywhere").children(value),
    mark(h),
  );

/** Copies an id that nobody reads: it is called by what it is, and shown to who points at it. */
export const CopyIdByName = <Msg>(h: Html.H<Msg>, value: string, name: string) => copies(h, value).children(name, mark(h));

/** The same where there is room for a mark only, beside the thing itself. */
export const CopyIdButton = <Msg>(h: Html.H<Msg>, id: string, extraClass?: string) =>
  Button(h, { variant: "ghost", size: "icon-xs", class: cn("text-muted-foreground", extraClass) })
    .attrs({ "aria-label": `Copy the id ${id}`, title: `Copy the id ${id}` })
    .on("click", () => copyText(id))
    .children(Icon(h, CopyIcon));
