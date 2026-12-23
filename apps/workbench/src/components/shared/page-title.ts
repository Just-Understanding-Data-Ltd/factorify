import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Button } from "@wb/components/ui/button";
import { Icon, type IconData } from "@wb/lib/icon";
import { RefreshCcwIcon } from "@wb/lib/icons";
import { cn } from "@wb/lib/utils";

interface PageTitleOptions {
  readonly title: string;
  readonly text: string;
  readonly icon?: IconData;
  readonly iconClass?: string;
}

/** What a page is called and is for, at its top. */
export const PageTitle = <Msg>(h: Html.H<Msg>, opts: PageTitleOptions) =>
  h.div.class("space-y-0.5").children(
    h.h1.class(cn("text-xl font-semibold tracking-tight", opts.icon && "flex items-center gap-2")).children(
      opts.icon ? Icon(h, opts.icon, { class: cn("size-5 text-sky-400", opts.iconClass) }) : null,
      opts.title,
    ),
    h.p.class("text-xs text-muted-foreground").children(opts.text),
  );

/** The top of a page that shows what there is: its title, a way to read it again, then what else can be done there. */
export const PageHeader = <Msg>(
  h: Html.H<Msg>,
  { onRefresh, actions, ...title }: PageTitleOptions & { readonly onRefresh: Msg; readonly actions?: ReadonlyArray<View.Content<Msg> | null> },
) =>
  h.div.class("flex flex-wrap items-center justify-between gap-x-4 gap-y-2").children(
    // A long text takes another line, rather than the place of the buttons beside it.
    h.div.class("min-w-0 flex-1 basis-60").children(PageTitle(h, title)),
    h.div.class("flex flex-wrap items-center gap-2").children(
      Button(h, { variant: "outline", size: "xs" })
        .on("click", onRefresh)
        .children(Icon(h, RefreshCcwIcon, { class: "size-3.5" }), "Refresh"),
      ...(actions ?? []),
    ),
  );
