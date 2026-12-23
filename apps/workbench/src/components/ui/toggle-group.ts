import type { Html } from "effect/ui/html";
import { ToggleGroup as ToggleGroupPrimitive } from "effect/ui/kit";
import { type ClassOption, cn } from "@wb/lib/utils";

interface ToggleOption<V extends string = string> {
  readonly value: V;
  readonly label: string;
  /** The label in full, where there is only room for a short one. */
  readonly name?: string;
}

/** One of a few things to choose from, all in view. `label` says what is chosen, for a screen reader. */
export const Segmented = <Msg, V extends string>(
  h: Html.H<Msg>,
  opts: ClassOption & {
    readonly label: string;
    readonly value: V;
    readonly options: ReadonlyArray<ToggleOption<V>>;
    readonly onPick: (event: { readonly value: V }) => Msg;
  },
) =>
  ToggleGroupPrimitive(h, {
    key: opts.label,
    props: { value: [opts.value], items: opts.options.map(({ value }) => ({ value })) },
    // Pressing what is chosen would choose nothing.
    onEmit: ({ value: [picked] }) => {
      const option = opts.options.find(({ value }) => value === picked);
      return option && opts.onPick({ value: option.value });
    },
    view: (group) =>
      group.root(h.div.class(cn("gap-0.5 rounded-lg bg-input/40 p-0.5", opts.class ?? "flex w-fit")).attr("aria-label", opts.label)).children(
        opts.options.map(({ value, label }) =>
          group
            .item({
              element: h.button.class(
                "inline-flex h-8 items-center justify-center rounded-md px-2.5 text-sm font-medium whitespace-nowrap text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 data-pressed:bg-input data-pressed:text-foreground sm:h-7 sm:text-xs",
              ),
              value,
            })
            .children(label),
        ),
      ),
  });

/** Any number of a few things, each on or off. */
export const Toggles = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly label: string;
    readonly value: ReadonlyArray<string>;
    readonly options: ReadonlyArray<ToggleOption>;
    readonly onPick: (event: { readonly value: ReadonlyArray<string> }) => Msg;
  },
) =>
  ToggleGroupPrimitive(h, {
    key: opts.label,
    props: { value: opts.value, multiple: true, items: opts.options.map(({ value }) => ({ value })) },
    onEmit: ({ value }) => opts.onPick({ value }),
    view: (group) =>
      group.root(h.div.class("flex w-fit flex-wrap gap-1").attr("aria-label", opts.label)).children(
        opts.options.map(({ value, label, name }) =>
          group
            .item({
              element: h.button
                .attr("aria-label", name)
                .class(
                  "inline-flex size-9 items-center justify-center rounded-lg border border-input bg-input/20 text-sm font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 data-pressed:border-primary data-pressed:bg-primary data-pressed:text-primary-foreground sm:size-8 sm:text-xs",
                ),
              value,
            })
            .children(label),
        ),
      ),
  });
