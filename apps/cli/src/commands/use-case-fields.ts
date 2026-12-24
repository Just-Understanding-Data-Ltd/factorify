/** The fields that a use case takes, for whoever types them. */
import type { UseCaseContract } from "@factorify/application/control-plane/catalog";
import { Option, Schema } from "effect";
import { table } from "./table";

const Kind = Schema.Struct({ type: Schema.optional(Schema.String), enum: Schema.optional(Schema.Array(Schema.Json)), description: Schema.optional(Schema.String) });
/** What the JSON Schema of an input says of its fields. One that may be left out may also be null there. */
const decodeInput = Schema.decodeUnknownSync(
  Schema.Struct({
    properties: Schema.optional(Schema.Record(Schema.String, Schema.Struct({ ...Kind.fields, anyOf: Schema.optional(Schema.Array(Kind)) }))),
    required: Schema.optional(Schema.Array(Schema.String)),
  }),
);

const TYPES: Readonly<Record<string, string>> = {
  string: "text",
  number: "a number",
  integer: "a whole number",
  boolean: "true or false",
  array: "a list in JSON",
  object: "an object in JSON",
};

interface Field {
  readonly name: string;
  readonly isNeeded: boolean;
  /** What it takes, such as `a number`. */
  readonly takes: string;
  readonly description: string | undefined;
}

export const fieldsOf = ({ input }: UseCaseContract): ReadonlyArray<Field> => {
  const { properties = {}, required = [] } = decodeInput(Schema.toJsonSchemaDocument(input).schema);
  return Object.entries(properties).map(([name, { anyOf, ...whole }]) => {
    const kinds = (anyOf ?? [whole]).filter(({ type }) => type !== "null");
    // A number or a flag in a query may be text as well, as all of a query is.
    const typed = kinds.some(({ type }) => type === "number" || type === "boolean") ? kinds.filter(({ type }) => type !== "string") : kinds;
    const takes = typed.map(({ type = "", enum: choices }) => (choices ? `one of ${choices.join(", ")}` : (TYPES[type] ?? "JSON")));
    return { name, isNeeded: required.includes(name), takes: [...new Set(takes)].join(" or "), description: whole.description ?? kinds[0]?.description };
  });
};

export const describeFields = (entry: UseCaseContract): ReadonlyArray<string> => {
  const fields = fieldsOf(entry);
  if (fields.length === 0) return ["It takes no fields."];
  return table(fields.map(({ name, isNeeded, takes, description }) => [`--${name}`, isNeeded ? "needed" : "", description === undefined ? takes : `${takes}. ${description}`]));
};

const decodeRead = Schema.decodeUnknownOption(Schema.JsonObject);

/** Why this input would not do what it says, though the control plane takes it: it would count another number or flag than the one that was typed. */
export const whyReplaced = (entry: UseCaseContract, input: Schema.JsonObject): string | undefined => {
  const counted = Option.getOrElse(Option.flatMap(Schema.decodeUnknownOption(entry.input)(input), decodeRead), (): Schema.JsonObject => ({}));
  const isReplaced = ({ name }: Field): boolean => {
    const [typed, counts] = [input[name], counted[name]];
    if (typed === undefined) return false;
    return typeof counts === "number" ? Number(typed) !== counts : typeof counts === "boolean" && String(typed) !== String(counts);
  };
  const field = fieldsOf(entry).find(isReplaced);
  if (field === undefined) return undefined;
  return `--${field.name} cannot be ${JSON.stringify(input[field.name])}. It takes ${field.takes}${field.description === undefined ? "." : `: ${field.description}`}`;
};
