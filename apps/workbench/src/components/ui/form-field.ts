import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Button } from "@wb/components/ui/button";
import { Input } from "@wb/components/ui/input";
import { NativeSelect, nativeSelectOptions } from "@wb/components/ui/native-select";
import { cn } from "@wb/lib/utils";

/** A form control under its label. */
export const Field = <Msg>(h: Html.H<Msg>, label: string, control: View.Content<Msg>) =>
  h.div.class("space-y-1").children(h.label.class("text-[11px] font-medium text-muted-foreground").children(label), control);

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
    NativeSelect(h, { size: "sm", class: "h-8 w-full text-xs bg-zinc-900", value, onChange }).children(nativeSelectOptions(h, options)),
  );

export const CheckboxField = <Msg>(
  h: Html.H<Msg>,
  opts: { readonly label: string; readonly checked: boolean; readonly onToggle: Msg; readonly class?: string },
) =>
  h.label.class(cn("flex cursor-pointer items-center gap-2 text-xs", opts.class)).children(
    h.input.attr("type", "checkbox").prop("checked", opts.checked).class("accent-sky-500").on("change", () => opts.onToggle),
    h.span.children(opts.label),
  );

/** The two ways out of a form in a modal. */
export const FormActions = <Msg>(
  h: Html.H<Msg>,
  opts: { readonly onCancel: Msg; readonly onSubmit: Msg; readonly submit: string; readonly disabled: boolean },
) =>
  h.div.class("flex justify-end gap-2").children(
    Button(h, { variant: "ghost", size: "xs" }).on("click", () => opts.onCancel).children("Cancel"),
    Button(h, { size: "xs" }).prop("disabled", opts.disabled).on("click", () => opts.onSubmit).children(opts.submit),
  );
