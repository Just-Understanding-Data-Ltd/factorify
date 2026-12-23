/** What a schedule gives its runs to start with: what they cannot do without, for beside the factory, and the rest, as fields or all of it as JSON. */
import type { Html } from "effect/ui/html";
import { Input } from "@wb/components/ui/input";
import { controlClass, fieldHintClass, fieldLabelClass, LabelledField } from "@wb/components/ui/labelled-field";
import { NativeSelect, nativeSelectOptions } from "@wb/components/ui/native-select";
import { Textarea } from "@wb/components/ui/textarea";
import { Segmented } from "@wb/components/ui/toggle-group";
import { fieldLabel, fieldText, othersIn, type StartField, type StartValues, valuesIn, withField, withText, withWay, wrongIn } from "@wb/features/schedules/start-values";
import { cn } from "@wb/lib/utils";

interface Values<Msg> {
  readonly start: StartValues;
  /** Those of the factory: what its runs need, and what else can be set. */
  readonly fields: ReadonlyArray<StartField>;
  readonly onChange: (start: StartValues) => Msg;
}

const listed = new Intl.ListFormat("en-GB");

/** What a field that is a choice offers, with the value that it has. */
const optionsOf = ({ type, options = [], isRequired }: StartField, value: string) => {
  const offered = type === "boolean" ? [{ value: "true", label: "Yes" }, { value: "false", label: "No" }] : options.map((option) => ({ value: option, label: option }));
  return [{ value: "", label: isRequired ? "Choose" : "Not set" }, ...offered, ...(value === "" || offered.some((option) => option.value === value) ? [] : [{ value, label: value }])];
};

/** What a value is for, and how one is written that has parts. */
const Hint = <Msg>(h: Html.H<Msg>, { type, description, example, isRequired }: StartField) => {
  const about = description ?? (isRequired ? "Each run is given this" : undefined);
  if (type !== "json") return about;
  const like = example === undefined ? [] : [", for example ", h.code.class("font-mono").children(JSON.stringify(example))];
  return [about === undefined ? null : h.span.class("block").children(about), h.span.class("block wrap-anywhere").children("As JSON", ...like)];
};

const ValueField = <Msg>(h: Html.H<Msg>, { start, field, onChange }: { readonly start: StartValues; readonly field: StartField; readonly onChange: (start: StartValues) => Msg }) => {
  const value = fieldText(start, field);
  // To type here would put a new JSON in the place of one that has a mistake.
  const disabled = valuesIn(start.text) === undefined;
  const onUpdate = (event: { readonly value: string }) => onChange(withField(start, field, event.value));
  // The form has fields of its own, and one of these may be called the same.
  const about = { key: `start ${field.key}`, label: fieldLabel(field), hint: Hint(h, field), wrong: wrongIn(start, [field])[field.key] };
  if (field.type === "json") {
    const area = Textarea(h, { class: "max-h-72 font-mono", props: { value, disabled }, onUpdate }).attrs({ spellcheck: "false", autocapitalize: "off" });
    return LabelledField(h, { ...about, class: "col-span-full" }, area);
  }
  if (field.type === "boolean" || field.type === "enum") {
    return LabelledField(h, about, NativeSelect(h, { class: `w-full ${controlClass}`, value, disabled, onChange: onUpdate }).children(nativeSelectOptions(h, optionsOf(field, value))));
  }
  // A line would run the lines of a longer text together.
  if (value.includes("\n")) return LabelledField(h, { ...about, class: "col-span-full" }, Textarea(h, { class: "max-h-72", props: { value, disabled }, onUpdate }));
  return LabelledField(
    h,
    about,
    Input(h, { class: controlClass, props: { value, disabled }, onUpdate }).attrs({
      placeholder: field.defaultValue === undefined ? undefined : `For example ${field.defaultValue}`,
      inputmode: field.type === "number" ? "decimal" : undefined,
    }),
  );
};

/** The fields side by side, one alone over the whole width, and those for JSON under them. */
const FieldGrid = <Msg>(h: Html.H<Msg>, { start, fields, onChange }: Values<Msg>) => {
  const plain = fields.filter(({ type }) => type !== "json");
  const asJson = fields.filter(({ type }) => type === "json");
  return h.div.class(cn("grid gap-4", plain.length > 1 && "sm:grid-cols-2")).children([...plain, ...asJson].map((field) => ValueField(h, { start, field, onChange })));
};

/** What the runs of a factory cannot do without, if there is anything. */
export const NeededValues = <Msg>(h: Html.H<Msg>, { start, fields, onChange }: Values<Msg>) => {
  const others = othersIn(start, fields);
  const needed = fields.filter(({ key, isRequired }) => isRequired && !others.includes(key));
  return needed.length === 0 ? null : h.div.attrs({ role: "group", "aria-label": "What each run is given" }).children(FieldGrid(h, { start, fields: needed, onChange }));
};

export const StartValuesFields = <Msg>(h: Html.H<Msg>, { start, fields, onChange }: Values<Msg>) => {
  const readable = valuesIn(start.text) !== undefined;
  const others = othersIn(start, fields);

  const asFields = () => [
    // A value that no field can show is not hidden behind an empty one.
    FieldGrid(h, { start, fields: fields.filter(({ key, isRequired }) => !isRequired && !others.includes(key)), onChange }),
    others.length === 0 ? null : h.p.class(fieldHintClass).children(`Also sent: ${listed.format(others)}. To change that, look at the JSON.`),
  ];

  const asJson = () =>
    LabelledField(
      h,
      {
        label: "The start values as JSON",
        hint: readable ? undefined : "They show as fields again once this is put right.",
        wrong: readable ? undefined : 'This is not a JSON object, such as {"topic": "Tides"}',
      },
      Textarea(h, { class: "min-h-28 font-mono", props: { value: start.text }, onUpdate: ({ value }) => onChange(withText(start, value)) }).attr("spellcheck", "false"),
    );

  return h.div.class("space-y-3").children(
    h.div.class("flex flex-wrap items-end justify-between gap-x-4 gap-y-2").children(
      h.div.class("min-w-0 flex-1 basis-56 space-y-0.5").children(
        h.div.class(fieldLabelClass).children("Start values"),
        h.p.class(fieldHintClass).children("What each run is given to begin with. What you leave empty is up to the factory."),
      ),
      Segmented(h, {
        label: "How to fill in the start values",
        value: start.way,
        options: [{ value: "fields", label: "Fields" }, { value: "json", label: "JSON" }],
        onPick: ({ value }) => onChange(withWay(start, value)),
      }),
    ),
    start.way === "json" ? asJson() : asFields(),
  );
};
