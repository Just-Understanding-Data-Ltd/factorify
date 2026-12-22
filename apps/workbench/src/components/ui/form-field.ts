import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Button } from "@wb/components/ui/button";
import { Input } from "@wb/components/ui/input";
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
  { label, value, onChange, options }: FieldOptions<Msg> & { readonly options: ReadonlyArray<{ readonly value: string; readonly label: string }> },
) =>
  Field(
    h,
    label,
    h.select
      .class("h-8 w-full rounded-md border border-input bg-zinc-900 px-2.5 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-ring")
      .prop("value", value)
      .on("change", onChange)
      .children(options.map((option) => h.option.key(option.value).attr("value", option.value).children(option.label))),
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
