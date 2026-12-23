import { ARM_MARKS } from "@domains/bandit-arms/api";
import { REASONING_LEVELS } from "@factorify/provider-core/model";
import { inWords } from "@factorify/sdk/factory-settings";
import { fieldsOf, type WorkflowSchemas } from "@factorify/sdk/protocol";
import { Array as Arr, Option, Schema } from "effect";

export const FactoryPayloadFieldSchema = Schema.Struct({
  key: Schema.String,
  label: Schema.String,
  type: Schema.Literals(["string", "number", "boolean", "enum"]),
  options: Schema.optional(Schema.Array(Schema.String)),
  defaultValue: Schema.optional(Schema.Union([Schema.String, Schema.Finite, Schema.Boolean])),
  description: Schema.optional(Schema.String),
});
export type FactoryPayloadField = typeof FactoryPayloadFieldSchema.Type;

const decodeArmConfig = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject));

/** What every arm can set about its agents, whatever its factory makes. Left blank, the agent's own setting counts. */
const AGENT_FIELDS: ReadonlyArray<FactoryPayloadField> = [
  { key: "provider", label: "Provider", type: "string", description: "A provider, by its id" },
  { key: "model", label: "Model", type: "string", description: "A model of that provider" },
  { key: "reasoning", label: "Reasoning Effort", type: "enum", options: REASONING_LEVELS },
];
const forAgents = new Set(AGENT_FIELDS.map(({ key }) => key));

const readAlternatives = Schema.decodeUnknownOption(Schema.Struct({ anyOf: Schema.Array(Schema.JsonObject) }));
const alternativesOf = (schema: Schema.JsonObject): ReadonlyArray<Schema.JsonObject> =>
  Option.match(readAlternatives(schema), { onNone: () => [schema], onSome: ({ anyOf }) => anyOf.flatMap(alternativesOf) });

/** A text, a number, a yes/no or nothing as JSON Schema says it, with the choices when there are some. */
const PlainSchema = Schema.Struct({
  type: Schema.Literals(["string", "number", "integer", "boolean", "null"]),
  enum: Schema.optionalKey(Schema.Array(Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]))),
});
const readPlain = Schema.decodeUnknownOption(Schema.Array(PlainSchema));
const readDescription = Schema.decodeUnknownOption(Schema.Struct({ description: Schema.String }));

/** The field that a form shows for a value. A list, an object or a mixture of kinds has none. */
export const fieldFor = (key: string, schema: Schema.JsonObject): FactoryPayloadField | undefined => {
  const alternatives = alternativesOf(schema);
  // Null stands for a setting that is left out, and "NaN" is among the words for the numbers that JSON lacks.
  const kinds = Option.getOrElse(readPlain(alternatives), () => []).filter((kind) => kind.type !== "null" && !kind.enum?.includes("NaN"));
  const [type, ...others] = new Set(kinds.map((kind) => (kind.type === "integer" ? "number" : kind.type)));
  if (type === undefined || type === "null" || others.length > 0) return undefined;
  const choices = kinds.every((kind) => kind.enum) ? kinds.flatMap((kind) => kind.enum ?? []).map(String) : [];
  const [said] = [schema, ...alternatives].flatMap((each) => Option.toArray(readDescription(each)));
  const description = [...(said ? [said.description] : []), ...(type === "number" && choices.length > 0 ? [`One of ${choices.join(", ")}`] : [])].join(". ");
  return {
    key,
    label: inWords(key),
    ...(type === "string" && choices.length > 0 ? { type: "enum", options: choices } : { type }),
    ...(description === "" ? {} : { description }),
  };
};

/**
 * What a new arm of a factory can set: the settings for its agents, and those that its workflow declares, each with a
 * value that an arm has. While the workflow declares none, they are every text, number or yes/no that the arms set
 * already (INV-WF-128).
 */
export const payloadFieldsOf = ({ settings }: WorkflowSchemas, armConfigsJson: ReadonlyArray<string>): ReadonlyArray<FactoryPayloadField> => {
  const examples = new Map<string, string | number | boolean>();
  for (const configJson of armConfigsJson) {
    // A config that is not an object sets nothing.
    for (const [key, value] of Object.entries(Option.getOrElse(decodeArmConfig(configJson), () => ({})))) {
      if (!ARM_MARKS.has(key) && !examples.has(key) && typeof value !== "object") examples.set(key, value);
    }
  }
  const guessed = [...examples].map(
    ([key, value]): FactoryPayloadField => ({ key, label: inWords(key), type: typeof value === "string" ? "string" : typeof value === "number" ? "number" : "boolean" }),
  );
  const fields = settings ? fieldsOf(settings).flatMap(({ name, schema }) => Arr.fromNullishOr(fieldFor(name, schema))) : guessed;
  return [
    ...AGENT_FIELDS,
    ...fields.filter(({ key }) => !forAgents.has(key)).map((field) => ({ ...field, ...(examples.has(field.key) ? { defaultValue: examples.get(field.key) } : {}) })),
  ];
};
