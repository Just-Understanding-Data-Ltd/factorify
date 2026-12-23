/** What a run of a factory is given, as far as its workflow says: a field for each thing in it, as a form asks for it. */
import { inWords } from "@factorify/sdk/factory-settings";
import { type AcceptedValue, fieldsOf, whyItDoesNotFit, type WorkflowSchemas } from "@factorify/sdk/protocol";
import { Array as Arr, Option, Record, Schema } from "effect";
import { FactoryPayloadFieldSchema, fieldFor } from "./payload-schema";

export const FactoryInputFieldSchema = Schema.Struct({
  ...FactoryPayloadFieldSchema.fields,
  /** `json`: a list, an object or a mixture, which has to be given as JSON. */
  type: Schema.Literals(["string", "number", "boolean", "enum", "json"]),
  /** Whether a run cannot do without it. */
  isRequired: Schema.Boolean,
  /** A value that fits as far as is known, to try things out with. Absent when nobody can make one up. */
  example: Schema.optionalKey(Schema.Json),
});
export type FactoryInputField = typeof FactoryInputFieldSchema.Type;

/** What JSON Schema says of a value, as far as an example can be made from it. */
const NodeSchema = Schema.Struct({
  $ref: Schema.optionalKey(Schema.String),
  type: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  examples: Schema.optionalKey(Schema.Array(Schema.Json)),
  default: Schema.optionalKey(Schema.Json),
  enum: Schema.optionalKey(Schema.Array(Schema.Json)),
  anyOf: Schema.optionalKey(Schema.Array(Schema.JsonObject)),
  pattern: Schema.optionalKey(Schema.String),
  minimum: Schema.optionalKey(Schema.Finite),
  maximum: Schema.optionalKey(Schema.Finite),
  prefixItems: Schema.optionalKey(Schema.Array(Schema.JsonObject)),
  items: Schema.optionalKey(Schema.JsonObject),
  properties: Schema.optionalKey(Schema.Record(Schema.String, Schema.JsonObject)),
  required: Schema.optionalKey(Schema.Array(Schema.String)),
});
const readNode = Schema.decodeUnknownOption(NodeSchema);
const nodeOf = (schema: Schema.JsonObject): typeof NodeSchema.Type => Option.getOrElse(readNode(schema), () => ({}));

/** What the workflow itself gives as an example. */
const saidExample = ({ examples: [first] = [], default: usual }: typeof NodeSchema.Type): Option.Option<Schema.Json> => Option.fromUndefinedOr(first ?? usual);

/** A value that is likely to fit. `within` are the definitions that it is a part of: one that holds itself ends there. */
const guess = (schema: Schema.JsonObject, definitions: AcceptedValue["definitions"], within: ReadonlyArray<string> = []): Option.Option<Schema.Json> => {
  const node = nodeOf(schema);
  const part = (inner: Schema.JsonObject | undefined) => (inner === undefined ? Option.none() : guess(inner, definitions, within));
  if (node.$ref !== undefined) {
    const name = node.$ref.replace("#/$defs/", "");
    const definition = definitions[name];
    return definition === undefined || within.includes(name) ? Option.none() : guess(definition, definitions, [...within, name]);
  }
  const said = Option.orElse(saidExample(node), () => Option.fromUndefinedOr(node.enum?.[0]));
  if (Option.isSome(said)) return said;
  if (node.anyOf) return Option.firstSomeOf(node.anyOf.map((each) => Option.filter(part(each), (value) => value !== null)));
  switch (node.type) {
    case "number":
    case "integer":
      return Option.some(Math.min(Math.max(1, node.minimum ?? 1), node.maximum ?? Infinity));
    case "boolean":
      return Option.some(true);
    case "null":
      return Option.some(null);
    case "array":
      return Option.some(Arr.getSomes((node.prefixItems ?? Arr.fromNullishOr(node.items)).map(part)));
    case "object":
      return Option.some(Record.getSomes(Object.fromEntries((node.required ?? []).map((key) => [key, part(node.properties?.[key])]))));
    default:
      return node.pattern === undefined ? Option.some("An example") : Option.none();
  }
};

const isPlain = Schema.is(Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]));

export const inputFieldsOf = ({ input }: WorkflowSchemas): ReadonlyArray<FactoryInputField> =>
  input === undefined
    ? []
    : fieldsOf(input).map(({ name, schema, isRequired }) => {
        const node = nodeOf(schema);
        const plain = fieldFor(name, { ...input, schema });
        const said = Option.getOrUndefined(saidExample(node));
        const example = Option.filter(guess(schema, input.definitions), (value) => whyItDoesNotFit({ ...input, schema }, value) === undefined);
        return {
          ...(plain ?? { key: name, label: inWords(name), type: "json" as const, ...(node.description === undefined ? {} : { description: node.description }) }),
          isRequired,
          ...(plain && plain.defaultValue === undefined && isPlain(said) ? { defaultValue: said } : {}),
          ...(Option.isNone(example) ? {} : { example: example.value }),
        };
      });
