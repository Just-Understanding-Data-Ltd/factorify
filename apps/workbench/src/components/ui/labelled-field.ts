import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Field as FieldPrimitive } from "effect/ui/kit";
import { type ClassOption, cn } from "@wb/lib/utils";

/** The name over something to fill in. */
export const fieldLabelClass = "block text-sm font-medium text-foreground";
/** What is said under it. */
export const fieldHintClass = "text-xs leading-relaxed text-muted-foreground";
/** A control that is easy to touch on a phone, where text that is smaller than this makes the page zoom in. */
export const controlClass = "h-9 text-base sm:h-8 md:text-sm";

/** One thing that is on or off, in a form that is sent as a whole. */
export const CheckField = <Msg>(h: Html.H<Msg>, opts: { readonly label: string; readonly checked: boolean; readonly onToggle: Msg }) =>
  h.label.class("flex min-h-6 w-fit cursor-pointer items-center gap-2.5 text-sm").children(
    h.input.attr("type", "checkbox").prop("checked", opts.checked).class("size-4 shrink-0 accent-sky-500").on("change", () => opts.onToggle),
    opts.label,
  );

/** One thing to fill in: its name over the control, and under the control what it is for and what is wrong with it. */
export const LabelledField = <Msg, B extends View.PartTarget<"button" | "input" | "select" | "textarea">>(
  h: Html.H<Msg>,
  opts: ClassOption & {
    readonly label: string;
    readonly hint?: View.Input<Msg>;
    readonly wrong?: string | undefined;
    /** What tells it from another with the same name on the page, such as the "Model" of each agent. */
    readonly key?: string;
  },
  control: B,
) =>
  FieldPrimitive(h, {
    key: opts.key ?? opts.label,
    props: { described: Boolean(opts.hint), invalid: opts.wrong !== undefined },
    view: (field) =>
      field.root(h.div.class(cn("min-w-0 space-y-1.5", opts.class))).children(
        field.label(h.label.class(fieldLabelClass)).children(opts.label),
        field.control(control),
        opts.hint ? field.description(h.p.class(fieldHintClass)).children(opts.hint) : null,
        field.error(h.p.class("text-xs leading-relaxed text-red-300"))?.children(opts.wrong),
      ),
  });
