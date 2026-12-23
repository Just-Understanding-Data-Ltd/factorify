/** What a run is given, as the fields of a form and back. */
import { Option, Schema } from "effect";
import { sentence } from "@wb/lib/utils";

export const InputField = Schema.Struct({
  key: Schema.String,
  /** `line` and `text` are both words, and differ in how much room they get. */
  kind: Schema.Literals(["line", "text", "number", "yes-no", "json"]),
  value: Schema.String,
});
export type InputField = typeof InputField.Type;

/** Longer words than this get more than a line. */
const LINE_LENGTH = 60;

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));
const decodeInput = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject));

/** A field for each value of an input, filled in with it. */
export const fieldsOf = (input: Schema.JsonObject): ReadonlyArray<InputField> =>
  Object.entries(input).map(([key, value]): InputField => {
    switch (typeof value) {
      case "string":
        return { key, kind: value.length > LINE_LENGTH || value.includes("\n") ? "text" : "line", value };
      case "number":
        return { key, kind: "number", value: String(value) };
      case "boolean":
        return { key, kind: "yes-no", value: String(value) };
      default:
        return { key, kind: "json", value: JSON.stringify(value, null, 2) };
    }
  });

const isBlank = ({ value }: InputField) => value.trim() === "";

/** What a field holds, if it can be read as what it is. */
const valueOf = ({ kind, value }: InputField): Option.Option<Schema.Json> => {
  switch (kind) {
    case "number":
      return Number.isFinite(Number(value)) ? Option.some(Number(value)) : Option.none();
    case "yes-no":
      return Option.some(value === "true");
    case "json":
      return decodeJson(value);
    default:
      return Option.some(value);
  }
};

/** Why a field can't be read as what it is, or null when it can. */
export const wrongWith = (field: InputField): string | null =>
  isBlank(field) || Option.isSome(valueOf(field)) ? null : field.kind === "number" ? "Not a number" : "Not valid JSON";

/** The input that fields make. A blank one is left out, and one that can't be read stays the words it is. */
export const inputOf = (fields: ReadonlyArray<InputField>): Schema.JsonObject =>
  Object.fromEntries(
    fields.flatMap((field): ReadonlyArray<readonly [string, Schema.Json]> => (isBlank(field) ? [] : [[field.key, Option.getOrElse(valueOf(field), () => field.value)]])),
  );

/** The input that a text of JSON holds, if it is one. Nothing at all is an empty one. */
export const inputIn = (text: string): Option.Option<Schema.JsonObject> => (text.trim() === "" ? Option.some({}) : decodeInput(text));

/** What a value of an input is called, in words: `maxWords` is "Max words". */
export const fieldName = (key: string): string =>
  sentence(key.replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim().toLowerCase()) || key;
