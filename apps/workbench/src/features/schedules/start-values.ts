/**
 * What a schedule gives its runs to start with: a JSON object, that can be filled in as fields for what the
 * factory declares. A field that is left empty is not sent, so that the factory or the variant decides.
 */
import type { FactoryPayloadField } from "@factorify/application/control-plane/schemas";
import { Option, Record, Schema } from "effect";

export const StartValuesSchema = Schema.Struct({
  way: Schema.Literals(["fields", "json"]),
  /** The JSON, which the fields are read from and written to. */
  text: Schema.String,
  /** Numbers as they were typed, by the key of their field: "1.0", or "12a", which the JSON cannot hold. */
  typed: Schema.Record(Schema.String, Schema.String),
});
export type StartValues = typeof StartValuesSchema.Type;

const decodeObject = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject));

/** The values that a text says, or undefined while it is no JSON object. An empty one says none. */
export const valuesIn = (text: string): Schema.JsonObject | undefined => (text.trim() === "" ? {} : Option.getOrUndefined(decodeObject(text)));

/** What was saved, shown as fields when it can be. */
export const startOf = (text: string): StartValues => ({ way: valuesIn(text) === undefined ? "json" : "fields", text, typed: {} });

/** What a field is called: "Length sec", and "Voice URL". */
export const fieldLabel = ({ label }: FactoryPayloadField): string =>
  label
    .split(" ")
    .map((word, index) => (index === 0 || (word.length > 1 && word === word.toUpperCase()) ? word : word.toLowerCase()))
    .join(" ");

/** A value as a field shows it, or undefined for one that no field can. */
const inField = (value: Schema.Json): string | undefined => (typeof value === "object" ? undefined : String(value));
const isNumber = (text: string): boolean => text.trim() !== "" && Number.isFinite(Number(text));

/** What stands in a field. */
export const fieldText = ({ text, typed }: StartValues, { key }: FactoryPayloadField): string => typed[key] ?? inField(valuesIn(text)?.[key] ?? "") ?? "";

/** The keys of what is sent that no field shows. */
export const othersIn = ({ text }: StartValues, fields: ReadonlyArray<FactoryPayloadField>): ReadonlyArray<string> =>
  Object.entries(valuesIn(text) ?? {}).flatMap(([key, value]) => (fields.some((field) => field.key === key) && inField(value) !== undefined ? [] : [key]));

const readAs = (type: FactoryPayloadField["type"], text: string): Schema.Json | undefined => {
  if (text.trim() === "") return undefined;
  if (type === "number") return isNumber(text) ? Number(text) : undefined;
  return type === "boolean" ? text === "true" : text;
};

/** With another text in one of the fields. */
export const withField = (start: StartValues, { key, type }: FactoryPayloadField, text: string): StartValues => {
  const values = valuesIn(start.text) ?? {};
  const value = readAs(type, text);
  const changed = value === undefined ? Record.filter(values, (_, other) => other !== key) : { ...values, [key]: value };
  const typed = Record.remove(start.typed, key);
  return { ...start, text: JSON.stringify(changed, null, 2), typed: type === "number" && text.trim() !== "" ? { ...typed, [key]: text } : typed };
};

/** With another JSON, which counts for all that it says. */
export const withText = (start: StartValues, text: string): StartValues => {
  const values = valuesIn(text);
  return { ...start, text, typed: Record.filter(start.typed, (raw, key) => !isNumber(raw) && values?.[key] === undefined) };
};

/** Shown the other way. The fields cannot show a JSON that has a mistake. */
export const withWay = (start: StartValues, way: StartValues["way"]): StartValues => (way === "fields" && valuesIn(start.text) === undefined ? start : { ...start, way });

/** What is wrong in the fields, by key. */
export const wrongIn = ({ typed }: StartValues, fields: ReadonlyArray<FactoryPayloadField>): Readonly<Record<string, string>> =>
  Object.fromEntries(fields.flatMap(({ key }) => (typed[key] === undefined || isNumber(typed[key]) ? [] : [[key, "Give a number"]])));
