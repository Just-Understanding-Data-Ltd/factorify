import type { Html } from "effect/ui/html";
import { Menu as MenuPrimitive } from "effect/ui/kit";
import { Button } from "@wb/components/ui/button";
import { Icon, type IconData } from "@wb/lib/icon";
import { MoreHorizontalIcon } from "@wb/lib/icons";

export interface MenuAction<Value extends string = string> {
  readonly value: Value;
  readonly label: string;
  readonly icon: IconData;
  /** It takes something away: it stands apart from the rest, in red. */
  readonly destructive?: boolean;
  readonly disabled?: boolean;
}

/** What can be done with one thing in a list, behind three dots. `label` says with what, for a screen reader. */
export const ActionsMenu = <Msg, Value extends string>(
  h: Html.H<Msg>,
  opts: {
    /** Of its button: a dialog that one of the actions opens gives the focus back to it. */
    readonly id: string;
    readonly label: string;
    readonly open: boolean;
    readonly actions: ReadonlyArray<MenuAction<Value>>;
    readonly onOpen: Msg;
    readonly onClose: Msg;
    readonly onPick: (value: Value) => Msg;
  },
) =>
  MenuPrimitive(h, {
    key: opts.id,
    props: { open: opts.open, align: "end", sideOffset: 4, items: opts.actions.map(({ value, label, disabled }) => ({ value, label, disabled })) },
    onEmit: {
      RequestedOpen: () => opts.onOpen,
      RequestedClose: () => opts.onClose,
      Picked: ({ value }) => {
        const picked = opts.actions.find((action) => action.value === value);
        return picked && opts.onPick(picked.value);
      },
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
    },
    view: (menu) =>
      h.div.class("contents").children(
        menu
          .trigger({ element: Button(h, { variant: "ghost", size: "icon-sm", class: "text-muted-foreground" }).attrs({ id: opts.id, "aria-label": opts.label }) })
          .children(Icon(h, MoreHorizontalIcon)),
        menu.positioner(h.div.class("overflow-visible bg-transparent")).children(
          menu.popup(h.div.class("min-w-40 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-xl outline-none")).children(
            opts.actions.flatMap(({ value, label, icon, destructive }, index) => [
              destructive && index > 0 ? menu.separator(h.div.class("mx-2 my-1 h-px bg-border")).key(`before ${value}`) : null,
              menu
                .item({
                  element: h.div.class(
                    destructive
                      ? "flex min-h-9 cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-sm text-destructive outline-none select-none data-disabled:pointer-events-none data-disabled:opacity-50 data-highlighted:bg-destructive/15 sm:min-h-7"
                      : "flex min-h-9 cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-sm outline-none select-none data-disabled:pointer-events-none data-disabled:opacity-50 data-highlighted:bg-accent sm:min-h-7",
                  ),
                  value,
                })
                .children(Icon(h, icon, { class: destructive ? "size-4" : "size-4 text-muted-foreground" }), label),
            ]),
          ),
        ),
      ),
  });
