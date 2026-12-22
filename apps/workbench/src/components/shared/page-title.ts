import type { Html } from "effect/ui/html";
import { Button } from "@wb/components/ui/button";
import { Icon, type IconData } from "@wb/lib/icon";
import { RefreshCcwIcon } from "@wb/lib/icons";
import { cn } from "@wb/lib/utils";

/** What a page is called and is for, at its top. */
export const PageTitle = <Msg>(
  h: Html.H<Msg>,
  opts: { readonly title: string; readonly text: string; readonly icon?: IconData; readonly iconClass?: string },
) =>
  h.div.class("space-y-0.5").children(
    h.h1.class(cn("text-xl font-semibold tracking-tight", opts.icon && "flex items-center gap-2")).children(
      opts.icon ? Icon(h, opts.icon, { class: cn("size-5 text-sky-400", opts.iconClass) }) : null,
      opts.title,
    ),
    h.p.class("text-xs text-muted-foreground").children(opts.text),
  );

export const RefreshButton = <Msg>(h: Html.H<Msg>, message: Msg) =>
  Button(h, { variant: "outline", size: "xs" })
    .on("click", () => message)
    .children(Icon(h, RefreshCcwIcon, { class: "size-3.5" }), "Refresh");
