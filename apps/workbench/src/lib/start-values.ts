/**
 * What a run is given to start with, by a schedule or by hand: a JSON object, that can be filled in as fields for
 * what the factory declares. A field that is left empty is not sent, so that the factory or the arm decides.
 */
import type { FactoryInputField } from "@factorify/application/control-plane/schemas";
import { Option, Record, Schema } from "effect";
import type { FactoryRow } from "./types";
import { sentence } from "./utils";

export const StartValuesSchema = Schema.Struct({
  way: Schema.Literals(["fields", "json"]),
  /** The JSON, which the fields are read from and written to. */
  text: Schema.String,
  /** What was typed into a field for a number or for JSON, by its key: "1.0", or "12a", which the JSON cannot hold. */
  typed: Schema.Record(Schema.String, Schema.String),
});
export type StartValues = typeof StartValuesSchema.Type;
export interface StartField extends FactoryInputField {
  /** Whether what was in it at first takes more than a line. */
  readonly isLong?: boolean;
}

const decodeObject = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject));
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

/** What the workflow of a factory reads of a run, and then what an arm can set, which a schedule can set otherwise. */
export const startFieldsOf = (factory: Pick<FactoryRow, "inputFields" | "payloadFields"> | undefined): ReadonlyArray<StartField> => {
  const { inputFields = [], payloadFields = [] } = factory ?? {};
  return [...inputFields, ...payloadFields.filter(({ key }) => !inputFields.some((field) => field.key === key)).map((field) => ({ ...field, isRequired: false }))];
};

/** Longer words than this take more than a line. */
const LINE_LENGTH = 60;
const takesLines = (value: Schema.Json | undefined): boolean => typeof value === "string" && (value.length > LINE_LENGTH || value.includes("\n"));

const typeOf = (value: Schema.Json): StartField["type"] => {
  switch (typeof value) {
    case "string":
      return "string";
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    default:
      return "json";
  }
};

/** A field for a value that nothing is declared of: `maxWords` is "Max words", and takes a number when that is what it was. */
const fieldLike = (key: string, value: Schema.Json): StartField => ({
  key,
  label: sentence(key.replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim()) || key,
  type: typeOf(value),
  isRequired: false,
});

/** What the workflow of a factory reads of a run, and then what else one was `given`. */
export const inputFieldsOf = (factory: Pick<FactoryRow, "inputFields"> | undefined, given: Schema.JsonObject): ReadonlyArray<StartField> => {
  const declared: ReadonlyArray<StartField> = factory?.inputFields ?? [];
  const others = Object.entries(given).flatMap(([key, value]) => (declared.some((field) => field.key === key) ? [] : [fieldLike(key, value)]));
  return [...declared, ...others].map((field) => ({ ...field, isLong: takesLines(given[field.key]) }));
};

/** The values that a text says, or undefined while it is no JSON object. An empty one says none. */
export const valuesIn = (text: string): Schema.JsonObject | undefined => (text.trim() === "" ? {} : Option.getOrUndefined(decodeObject(text)));

/** What was saved, shown as fields when it can be. */
export const startOf = (text: string): StartValues => ({ way: valuesIn(text) === undefined ? "json" : "fields", text, typed: {} });

/** What a field is called: "Length sec", and "Voice URL". */
export const fieldLabel = ({ label }: StartField): string =>
  label
    .split(" ")
    .map((word, index) => (index === 0 || (word.length > 1 && word === word.toUpperCase()) ? word : word.toLowerCase()))
    .join(" ");

/** Whether there are texts that a field of this kind cannot read, or that say the same in another way. */
const isRead = ({ type }: StartField): boolean => type === "number" || type === "json";

const readAs = ({ type }: StartField, text: string): Schema.Json | undefined => {
  if (text.trim() === "") return undefined;
  switch (type) {
    case "number":
      return Number.isFinite(Number(text)) ? Number(text) : undefined;
    case "json":
      return Option.getOrUndefined(decodeJson(text));
    case "boolean":
      return text === "true";
    default:
      return text;
  }
};

/** A value as a field shows it, or undefined for one that this field cannot. */
const inField = ({ type }: StartField, value: Schema.Json): string | undefined =>
  type === "json" ? JSON.stringify(value, null, 2) : typeof value === "object" ? undefined : String(value);

const typedIn = ({ typed }: StartValues, field: StartField): string | undefined => (isRead(field) ? typed[field.key] : undefined);

/** What stands in a field. */
export const fieldText = (start: StartValues, field: StartField): string => {
  const value = valuesIn(start.text)?.[field.key];
  return typedIn(start, field) ?? (value === undefined ? undefined : inField(field, value)) ?? "";
};

/** The keys of what is sent that no field shows. */
export const othersIn = ({ text }: StartValues, fields: ReadonlyArray<StartField>): ReadonlyArray<string> =>
  Object.entries(valuesIn(text) ?? {}).flatMap(([key, value]) => (fields.some((field) => field.key === key && inField(field, value) !== undefined) ? [] : [key]));

/** With another text in one of the fields. */
export const withField = (start: StartValues, field: StartField, text: string): StartValues => {
  const { key } = field;
  const values = valuesIn(start.text) ?? {};
  const value = readAs(field, text);
  const changed = value === undefined ? Record.filter(values, (_, other) => other !== key) : { ...values, [key]: value };
  const typed = Record.remove(start.typed, key);
  return { ...start, text: JSON.stringify(changed, null, 2), typed: isRead(field) && text.trim() !== "" ? { ...typed, [key]: text } : typed };
};

/** With another JSON, which counts for all that it says. What was typed into a field and could not be sent stays there. */
export const withText = (start: StartValues, text: string): StartValues => {
  const [was, values] = [valuesIn(start.text), valuesIn(text)];
  return { ...start, text, typed: Record.filter(start.typed, (_, key) => was?.[key] === undefined && values?.[key] === undefined) };
};

/** Shown the other way. The fields cannot show a JSON that has a mistake. */
export const withWay = (start: StartValues, way: StartValues["way"]): StartValues => (way === "fields" && valuesIn(start.text) === undefined ? start : { ...start, way });

/** What is wrong in the fields, by key. */
export const wrongIn = (start: StartValues, fields: ReadonlyArray<StartField>): Readonly<Record<string, string>> =>
  Object.fromEntries(
    fields.flatMap((field) => {
      const typed = typedIn(start, field);
      return typed === undefined || readAs(field, typed) !== undefined ? [] : [[field.key, field.type === "json" ? "This is not valid JSON" : "Give a number"]];
    }),
  );

/** What a run cannot do without that is not there yet. Of a JSON with a mistake nobody can tell. */
export const missingIn = (start: StartValues, fields: ReadonlyArray<StartField>): ReadonlyArray<StartField> => {
  const [values, wrong] = [valuesIn(start.text), wrongIn(start, fields)];
  return values === undefined ? [] : fields.filter(({ key, isRequired }) => isRequired && values[key] === undefined && !(key in wrong));
};
