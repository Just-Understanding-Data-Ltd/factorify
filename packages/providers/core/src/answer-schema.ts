/**
 * Which JSON Schema an agent's own program may be given for its answer. A program fails the whole turn for one that it
 * cannot read, before the agent has said a word, and an answer that is only described in the prompt is checked all the same.
 * So anything that Claude Code or Antigravity was not seen to take is left to the prompt.
 */
import { Option, Schema } from "effect";

const isObject = Schema.is(Schema.JsonObject);
const readObject = Schema.decodeUnknownOption(Schema.JsonObject);
const isList = Schema.is(Schema.Array(Schema.Json));

/** Words whose value is no schema. */
const PLAIN = new Set([
  "$ref",
  "description",
  "enum",
  "exclusiveMaximum",
  "exclusiveMinimum",
  "format",
  "maximum",
  "maxItems",
  "maxLength",
  "minimum",
  "minItems",
  "minLength",
  "pattern",
  "required",
  "title",
  "type",
]);
/** What Claude's API takes as the name of a field. */
const FIELD = /^[a-zA-Z0-9_.-]{1,64}$/;

const isReadable = (schema: Schema.Json | undefined): boolean =>
  isObject(schema) &&
  (schema["type"] === undefined || typeof schema["type"] === "string") &&
  // Gemini's API asks of every list what is in it.
  (schema["type"] !== "array" || isObject(schema["items"])) &&
  Object.entries(schema).every(([word, value]) => {
    if (PLAIN.has(word)) return true;
    if (word === "items") return isReadable(value);
    if (word === "additionalProperties") return typeof value === "boolean" || isReadable(value);
    if (word === "anyOf" || word === "allOf") return isList(value) && value.every(isReadable);
    if (word === "properties") return isObject(value) && Object.entries(value).every(([name, field]) => FIELD.test(name) && isReadable(field));
    return word === "$defs" && isObject(value) && Object.values(value).every(isReadable);
  });

/** A schema with a name is only a reference to what it says. */
const opened = (schema: Schema.JsonObject): Schema.JsonObject => {
  const { $ref, $defs, ...besides } = schema;
  const name = typeof $ref === "string" ? /^#\/\$defs\/([^/~%]+)$/.exec($ref)?.[1] : undefined;
  if (name === undefined || !isObject($defs)) return schema;
  return Option.match(readObject($defs[name]), { onNone: () => schema, onSome: (named) => ({ ...named, ...besides, $defs }) });
};

/** The schema to give, or undefined when the prompt alone has to do. Both programs have the answer given to a tool, whose input is an object. */
export const schemaToHoldTo = (schema: Schema.JsonObject | undefined): Schema.JsonObject | undefined => {
  if (schema === undefined) return undefined;
  const whole = opened(schema);
  return whole["type"] === "object" && whole["anyOf"] === undefined && whole["allOf"] === undefined && isReadable(whole) ? whole : undefined;
};
