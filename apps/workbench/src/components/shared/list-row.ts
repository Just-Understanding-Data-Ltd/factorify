/** A row in the lists of what starts runs: what it is, two facts about it, whether it is on, and what can be done with it. */
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Button } from "@wb/components/ui/button";
import { ActionsMenu, type MenuAction } from "@wb/components/ui/menu";
import { Switch } from "@wb/components/ui/switch";
import { Icon } from "@wb/lib/icon";
import { TriangleAlertIcon } from "@wb/lib/icons";
import { cn } from "@wb/lib/utils";

/** The button behind which the actions of a row are, to which the focus returns from what they open. */
export const actionsId = (id: string): string => `actions-${id}`;

/** What is said smaller, under something else. */
export const detailClass = "text-xs text-muted-foreground";

interface Fact<Msg> {
  readonly text: View.Input<Msg>;
  readonly detail?: View.Input<Msg>;
  /** It says that nothing goes on. */
  readonly quiet?: boolean;
  /** The colour of a dot before it. */
  readonly dot?: string;
}

/** The facts are under each other on a phone, side by side on a wider page, and columns on a wide one. */
const factClass = "col-span-2 flex min-w-0 flex-wrap items-baseline gap-x-2 text-sm @min-[46rem]/row:col-span-1 @min-[46rem]/row:row-start-1 @min-[46rem]/row:block";

const FactView = <Msg>(h: Html.H<Msg>, { text, detail, quiet = false, dot }: Fact<Msg>, place: string) =>
  h.div.class(cn(factClass, place)).children(
    dot === undefined
      ? h.div.class(quiet ? "text-muted-foreground" : "text-foreground").children(text)
      : h.div.class("flex min-w-0 items-baseline gap-2").children(h.span.class(cn("size-1.5 shrink-0 -translate-y-px rounded-full", dot)), text),
    detail === undefined ? null : h.div.class(cn(detailClass, dot !== undefined && "@min-[46rem]/row:pl-3.5")).children(detail),
  );

/** The factory of a row, unless the name says it already. */
export const FactoryLine = <Msg>(h: Html.H<Msg>, name: string, factory: string) =>
  name.toLowerCase().includes(factory.toLowerCase()) ? null : h.p.class(cn(detailClass, "wrap-anywhere")).children(factory);

/** What stands in its way, across the whole row. In red when it cannot start anything until `remedy` is done in its form. */
export const RowWarning = <Msg>(h: Html.H<Msg>, { remedy, onEdit }: { readonly remedy: string | undefined; readonly onEdit: Msg }, ...text: ReadonlyArray<View.Input<Msg>>) =>
  h.div.class(cn("mt-2 flex items-start gap-2 text-xs leading-relaxed", remedy === undefined ? "text-amber-300" : "text-red-300")).children(
    Icon(h, TriangleAlertIcon, { class: "mt-0.5 size-3.5 shrink-0" }),
    h.p.class("min-w-0 wrap-anywhere").children(
      ...text,
      remedy === undefined ? null : Button(h, { variant: "link", class: "h-auto p-0 text-xs font-medium text-foreground underline" }).on("click", () => onEdit).children(remedy),
    ),
  );

/** What a person does with a row, and whether something is being done with it now. */
export interface RowControls<Msg, Action extends string> {
  readonly busy: boolean;
  readonly menuOpen: boolean;
  readonly onMenu: (open: boolean) => Msg;
  readonly onAction: (action: Action) => Msg;
  readonly onSwitch: (on: boolean) => Msg;
}

export const ListRow = <Msg, Action extends string, R = never>(
  h: Html.H<Msg>,
  opts: RowControls<Msg, Action> & {
    readonly id: string;
    readonly name: string;
    readonly on: boolean;
    /** What it is, under its name. */
    readonly about: ReadonlyArray<View.Input<Msg>>;
    readonly facts: readonly [Fact<Msg>, Fact<Msg>];
    readonly actions: ReadonlyArray<MenuAction<Action>>;
  },
  ...below: ReadonlyArray<View.Input<Msg, R>>
) => {
  const { id, name, busy } = opts;
  return h.li.key(id).class("@container/row px-3 py-3.5 sm:px-4").children(
    h.div
      .class(cn(
        "grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1.5 @min-[40rem]/row:grid-cols-[minmax(0,3fr)_minmax(0,2fr)_auto]",
        "@min-[46rem]/row:grid-cols-[minmax(0,1fr)_12rem_14rem_auto] @min-[46rem]/row:items-center @min-[46rem]/row:gap-x-6",
      ))
      .children(
        h.div.class("min-w-0 space-y-0.5 @min-[40rem]/row:col-span-2 @min-[46rem]/row:col-span-1").children(
          h.h3.class("text-sm font-medium wrap-anywhere text-foreground").children(name),
          ...opts.about,
        ),
        h.div.class("col-start-2 row-start-1 flex items-center gap-1 self-start @min-[40rem]/row:col-start-3 @min-[46rem]/row:col-start-4 @min-[46rem]/row:self-center").children(
          Switch(h, { label: name, checked: opts.on, disabled: busy, onToggle: ({ checked }) => opts.onSwitch(checked) }),
          ActionsMenu(h, {
            id: actionsId(id),
            label: `Actions for ${name}`,
            open: opts.menuOpen,
            actions: opts.actions.map((action) => ({ ...action, disabled: busy || action.disabled === true })),
            onOpen: opts.onMenu(true),
            onClose: opts.onMenu(false),
            onPick: opts.onAction,
          }),
        ),
        FactView(h, opts.facts[0], "@min-[40rem]/row:col-span-1 @min-[46rem]/row:col-start-2"),
        FactView(h, opts.facts[1], "@min-[46rem]/row:col-start-3"),
      ),
    ...below,
  );
};
