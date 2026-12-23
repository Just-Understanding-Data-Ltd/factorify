import type { Html } from "effect/ui/html";
import { Input } from "@wb/components/ui/input";
import { NativeSelect, NativeSelectOption, nativeSelectOptions } from "@wb/components/ui/native-select";
import { Icon } from "@wb/lib/icon";
import { SearchIcon } from "@wb/lib/icons";
import type { FactoryRow } from "@wb/lib/types";
import { cn } from "@wb/lib/utils";

/** A list that takes one of a few values, all of them when it says so. It stands out while it leaves something out. */
export const ChoiceFilter = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly label: string;
    /** What it says while it leaves nothing out. */
    readonly all: string;
    readonly choices: Parameters<typeof nativeSelectOptions>[1];
    readonly value: string | undefined;
    readonly onChange: (event: { readonly value: string }) => Msg;
    readonly class?: string;
  },
) =>
  NativeSelect(h, { class: cn("text-xs", opts.value && "border-foreground/40 font-medium", opts.class), value: opts.value ?? "", onChange: opts.onChange })
    .attr("aria-label", opts.label)
    .children(NativeSelectOption(h).attr("value", "").children(opts.all), nativeSelectOptions(h, opts.choices));

export const factoryOptions = <Msg>(h: Html.H<Msg>, factories: ReadonlyArray<FactoryRow>) =>
  nativeSelectOptions(h, factories.map(({ id, name }) => ({ value: id, label: name })));

/** Which factory's rows a list shows. */
export const FactoryFilter = <Msg>(
  h: Html.H<Msg>,
  factories: ReadonlyArray<FactoryRow>,
  value: string | undefined,
  onChange: (event: { readonly value: string }) => Msg,
) => ChoiceFilter(h, { label: "Factory", all: "All factories", choices: factories.map(({ id, name }) => ({ value: id, label: name })), value, onChange, class: "w-44" });

/** The words the rows of a list have to hold. */
export const SearchFilter = <Msg>(h: Html.H<Msg>, placeholder: string, value: string | undefined, onUpdate: (event: { readonly value: string }) => Msg) =>
  h.div.class("relative min-w-48 flex-1 sm:max-w-sm").children(
    Icon(h, SearchIcon, { class: "pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" }),
    Input(h, { class: "h-8 pl-8 text-xs", props: { value: value ?? "" }, onUpdate }).attrs({ "aria-label": placeholder, placeholder }),
  );
