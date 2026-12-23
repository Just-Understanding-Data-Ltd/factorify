import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Card, CardContent, CardHeader, CardTitle } from "@wb/components/ui/card";
import { Icon, type IconData } from "@wb/lib/icon";
import { cn } from "@wb/lib/utils";

interface Choice<Msg> {
  readonly id: string;
  readonly name: string;
  readonly about: string;
  readonly badge: View.Content<Msg> | null;
}

/** The list beside a page's content, which says whose content that is. */
export const ChoiceCard = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly title: string;
    readonly icon?: IconData;
    readonly choices: ReadonlyArray<Choice<Msg>>;
    readonly chosenId: string | undefined;
    readonly onChoose: (id: string) => Msg;
    /** What it says while there is nothing to choose. */
    readonly empty: string;
  },
) =>
  Card(h, { size: "sm", class: "lg:col-span-4 bg-zinc-950/85 border-border/70" }).children(
    CardHeader(h, { class: "pb-2" }).children(
      CardTitle(h, { class: "text-xs font-semibold uppercase tracking-wider text-muted-foreground" }).children(`${opts.title} (${opts.choices.length})`),
    ),
    CardContent(h, { class: "p-2 space-y-1" }).children(
      opts.choices.length === 0
        ? h.div.class("px-3 py-6 text-center text-xs text-muted-foreground").children(opts.empty)
        : opts.choices.map(({ id, name, about, badge }) =>
            h.button
              .key(id)
              .attr("type", "button")
              .class(
                cn(
                  "w-full text-left rounded-lg px-3 py-2.5 transition-colors flex items-center justify-between gap-2",
                  id === opts.chosenId ? "bg-accent text-accent-foreground ring-1 ring-border" : "hover:bg-muted/50",
                ),
              )
              .on("click", () => opts.onChoose(id))
              .children(
                h.div.class("min-w-0").children(
                  h.div.class("text-sm font-medium truncate flex items-center gap-1.5").children(
                    opts.icon ? Icon(h, opts.icon, { class: "size-3.5 shrink-0 opacity-75" }) : null,
                    name,
                  ),
                  h.div.class("text-[11px] font-mono text-muted-foreground truncate mt-0.5").children(about),
                ),
                badge,
              ),
          ),
    ),
  );
