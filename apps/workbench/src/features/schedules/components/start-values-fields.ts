/** What a schedule gives its runs to start with, as fields for what the factory declares or as JSON. */
import type { FactoryPayloadField } from "@factorify/application/control-plane/schemas";
import type { Html } from "effect/ui/html";
import { Input } from "@wb/components/ui/input";
import { fieldHintClass, fieldLabelClass, LabelledField } from "@wb/components/ui/labelled-field";
import { NativeSelect, nativeSelectOptions } from "@wb/components/ui/native-select";
import { Textarea } from "@wb/components/ui/textarea";
import { Segmented } from "@wb/components/ui/toggle-group";
import { controlClass } from "@wb/features/schedules/components/when-fields";
import { fieldLabel, fieldText, othersIn, type StartValues, valuesIn, withField, withText, withWay, wrongIn } from "@wb/features/schedules/start-values";

const listed = new Intl.ListFormat("en-GB");
const NOT_SET = { value: "", label: "Not set" };

/** What a field that is a choice offers, with the value that it has. */
const optionsOf = ({ type, options = [] }: FactoryPayloadField, value: string) => {
  const offered = type === "boolean" ? [{ value: "true", label: "Yes" }, { value: "false", label: "No" }] : options.map((option) => ({ value: option, label: option }));
  return [NOT_SET, ...offered, ...(value === "" || offered.some((option) => option.value === value) ? [] : [{ value, label: value }])];
};

export const StartValuesFields = <Msg>(
  h: Html.H<Msg>,
  opts: { readonly start: StartValues; readonly fields: ReadonlyArray<FactoryPayloadField>; readonly onChange: (start: StartValues) => Msg },
) => {
  const { start, fields, onChange } = opts;
  const readable = valuesIn(start.text) !== undefined;
  const others = othersIn(start, fields);
  const wrong = wrongIn(start, fields);

  const asFields = () => [
    h.div.class("grid gap-4 sm:grid-cols-2").children(
      // A value that no field can show is not hidden behind an empty one.
      fields.filter(({ key }) => !others.includes(key)).map((field) => {
        const value = fieldText(start, field);
        const onUpdate = (event: { readonly value: string }) => onChange(withField(start, field, event.value));
        const label = { label: fieldLabel(field), hint: field.description, wrong: wrong[field.key] };
        return field.type === "boolean" || field.type === "enum"
          ? LabelledField(h, label, NativeSelect(h, { class: `w-full ${controlClass}`, value, onChange: onUpdate }).children(nativeSelectOptions(h, optionsOf(field, value))))
          : LabelledField(
              h,
              label,
              Input(h, { class: controlClass, props: { value }, onUpdate }).attrs({
                placeholder: field.defaultValue === undefined ? undefined : `For example ${field.defaultValue}`,
                inputmode: field.type === "number" ? "decimal" : undefined,
              }),
            );
      }),
    ),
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
