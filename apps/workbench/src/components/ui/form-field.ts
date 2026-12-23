import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Button } from "@wb/components/ui/button";
import { Input } from "@wb/components/ui/input";
import { NativeSelect, nativeSelectOptions } from "@wb/components/ui/native-select";
import { cn } from "@wb/lib/utils";

/** One form control, named by the label around it, with what is `wrong` with its value beside the name. */
export const Field = <Msg>(h: Html.H<Msg>, label: string, control: View.Content<Msg>, wrong?: string | null) =>
  h.label.class("block space-y-1").children(
    h.span.class("flex items-center justify-between text-[11px] font-medium text-muted-foreground").children(
      `${label} `,
      wrong ? h.span.class("text-rose-400").children(wrong) : null,
    ),
    control,
  );

interface FieldOptions<Msg> {
  readonly label: string;
  readonly value: string;
  readonly onChange: (event: { readonly value: string }) => Msg;
}

export const TextField = <Msg>(
  h: Html.H<Msg>,
  { label, value, onChange, placeholder, mono, secret }: FieldOptions<Msg> & { readonly placeholder: string; readonly mono?: boolean; readonly secret?: boolean },
) =>
  Field(
    h,
    label,
    Input(h, { class: cn("h-8 text-xs bg-zinc-900", mono && "font-mono"), props: { value }, onUpdate: onChange }).attrs({
      ...(secret ? { type: "password" } : {}),
      placeholder,
    }),
  );

export const SelectField = <Msg>(
  h: Html.H<Msg>,
  { label, value, onChange, options }: FieldOptions<Msg> & { readonly options: Parameters<typeof nativeSelectOptions>[1] },
) =>
  Field(
    h,
    label,
    NativeSelect(h, { class: "w-full text-xs bg-zinc-900", value, onChange }).children(nativeSelectOptions(h, options)),
  );

export const CheckboxField = <Msg>(
  h: Html.H<Msg>,
  opts: { readonly label: string; readonly checked: boolean; readonly onToggle: Msg; readonly class?: string },
) =>
  h.label.class(cn("flex cursor-pointer items-center gap-2 text-xs", opts.class)).children(
    h.input.attr("type", "checkbox").prop("checked", opts.checked).class("accent-sky-500").on("change", () => opts.onToggle),
    h.span.children(opts.label),
  );

/** The ways out of a form in a modal: what puts back the default, when there is one, then leaving it, then sending it. */
export const FormActions = <Msg>(
  h: Html.H<Msg>,
  opts: { readonly onCancel: Msg; readonly onSubmit: Msg; readonly submit: string; readonly disabled: boolean; readonly reset?: { readonly label: string; readonly onReset: Msg } },
) =>
  h.div.class("flex w-full items-center justify-end gap-2").children(
    opts.reset && Button(h, { variant: "ghost", size: "xs", class: "mr-auto", props: { disabled: opts.disabled } }).on("click", opts.reset.onReset).children(opts.reset.label),
    Button(h, { variant: "ghost", size: "xs" }).on("click", () => opts.onCancel).children("Cancel"),
    Button(h, { size: "xs" }).prop("disabled", opts.disabled).on("click", () => opts.onSubmit).children(opts.submit),
  );
