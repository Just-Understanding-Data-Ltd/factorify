/**
 * Which JSON Schema an agent's own program may be given for its answer. A program fails the whole turn for one that it
 * cannot read, before the agent has said a word, and an answer that is only described in the prompt is checked all the same.
 * So anything that Claude Code or Antigravity was not seen to take is left to the prompt.
 */
import { Array as Arr, Option, Schema } from "effect";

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

const inEach = (schemas: Schema.JsonObject, change: (schema: Schema.Json, word: string) => Schema.Json): Schema.JsonObject =>
  Object.fromEntries(Object.entries(schemas).map(([word, schema]) => [word, change(schema, word)]));

/**
 * The same with every list whose places are said one by one (`prefixItems`), which no program was seen to take, as a list of so
 * many of what may stand in any of them. That allows more. Which of them stands where is said in the prompt, and checked in the answer.
 */
const withPlainLists = (schema: Schema.JsonObject): Schema.JsonObject => {
  const { prefixItems: places, ...said } = schema;
  const plain = inEach(said, (value, word) => {
    if (word === "items" || word === "additionalProperties") return plainly(value);
    if (word === "anyOf" || word === "allOf") return isList(value) ? value.map(plainly) : value;
    return (word === "properties" || word === "$defs") && isObject(value) ? inEach(value, plainly) : value;
  });
  if (!isList(places)) return plain;
  const { items: others, ...list } = plain;
  const most = list["maxItems"];
  // Without a word on what comes after them, that can be anything.
  const isClosed = others === false || (typeof most === "number" && most <= places.length);
  if (!isClosed && !isObject(others)) return schema;
  const kinds = Arr.dedupeWith([...places.map(plainly), ...(isObject(others) && !isClosed ? [others] : [])], (one, other) => JSON.stringify(one) === JSON.stringify(other));
  const [first, ...more] = kinds;
  if (first === undefined) return schema;
  return { ...list, ...(isClosed ? { maxItems: most ?? places.length } : {}), items: more.length === 0 ? first : { anyOf: kinds } };
};
const plainly = (schema: Schema.Json): Schema.Json => (isObject(schema) ? withPlainLists(schema) : schema);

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
  const whole = withPlainLists(opened(schema));
  return whole["type"] === "object" && whole["anyOf"] === undefined && whole["allOf"] === undefined && isReadable(whole) ? whole : undefined;
};
