import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Input } from "@wb/components/ui/input";
import { NativeSelect, NativeSelectOption, nativeSelectOptions } from "@wb/components/ui/native-select";
import { factoryChoices } from "@wb/lib/factory-choice";
import { Icon } from "@wb/lib/icon";
import { SearchIcon } from "@wb/lib/icons";
import type { FactoryRow, WorkspaceRow } from "@wb/lib/types";
import { cn } from "@wb/lib/utils";

interface Choice {
  readonly value: string;
  readonly label: string;
  /** The heading that it stands under in the list. */
  readonly group?: string | undefined;
}

/**
 * A list that takes one of a few values, all of them when it says so. It stands out while it leaves something out. A
 * value that is none of them, as an old address may hold, is shown as it is.
 */
export const ChoiceFilter = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly label: string;
    /** What it says while it leaves nothing out. */
    readonly all: string;
    readonly choices: ReadonlyArray<Choice>;
    readonly value: string | undefined;
    readonly onChange: (event: { readonly value: string }) => Msg;
    /** How wide it is. On a phone it fills its line. */
    readonly class?: string;
  },
) => {
  const { all, choices, label, onChange, value } = opts;
  const isUnknown = value !== undefined && value !== "" && !choices.some((choice) => choice.value === value);
  const listed: ReadonlyArray<Choice> = isUnknown ? [...choices, { value, label: value }] : choices;
  return h.div.class(cn("max-sm:grow", opts.class)).children(
    NativeSelect(h, { class: cn("w-full text-xs", value && "border-foreground/40 font-medium"), value: value ?? "", onChange })
      .attr("aria-label", label)
      .children(
        NativeSelectOption(h).attr("value", "").children(all),
        [...new Set(listed.map(({ group }) => group))].flatMap((group): ReadonlyArray<View.Content<Msg>> => {
          const options = nativeSelectOptions(h, listed.filter((choice) => choice.group === group));
          return group === undefined ? options : [h.optgroup.key(group).attr("label", group).class("bg-[Canvas] text-[CanvasText]").children(options)];
        }),
      ),
  );
};

/** Which factory's rows a list shows. */
export const FactoryFilter = <Msg>(
  h: Html.H<Msg>,
  factories: ReadonlyArray<FactoryRow>,
  value: string | undefined,
  onChange: (event: { readonly value: string }) => Msg,
) => ChoiceFilter(h, { label: "Factory", all: "All factories", choices: factoryChoices(factories), value, onChange, class: "w-44" });

/**
 * Which workspace's rows a list shows. It is not there where no run belongs to a workspace, unless the address names
 * one all the same.
 */
export const WorkspaceFilter = <Msg>(
  h: Html.H<Msg>,
  workspaces: ReadonlyArray<WorkspaceRow>,
  value: string | undefined,
  onChange: (event: { readonly value: string }) => Msg,
) =>
  workspaces.length === 0 && !value
    ? null
    : ChoiceFilter(h, { label: "Workspace", all: "All workspaces", choices: workspaces.map(({ workspaceId }) => ({ value: workspaceId, label: workspaceId })), value, onChange, class: "w-44" });

/** The workspace that a run belongs to, as a small label beside it. */
export const WorkspaceBadge = <Msg>(h: Html.H<Msg>, workspaceId: string) =>
  h.span
    .attr("title", "The workspace it belongs to")
    .class("rounded-md border border-border px-1.5 text-[11px] text-foreground/80 wrap-anywhere")
    .children(h.span.class("sr-only").children("Workspace "), workspaceId);

/** The words the rows of a list have to hold. The browser gives it a cross that empties it, and so does Escape. */
export const SearchFilter = <Msg>(h: Html.H<Msg>, placeholder: string, value: string | undefined, onUpdate: (event: { readonly value: string }) => Msg) =>
  h.div.class("relative min-w-48 flex-1 sm:max-w-sm").children(
    Icon(h, SearchIcon, { class: "pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" }),
    Input(h, { class: "appearance-none pl-8 md:text-xs", props: { value: value ?? "" }, onUpdate }).attrs({ "aria-label": placeholder, placeholder, type: "search" }),
  );
