/** Values as the journal keeps them: JSON, of a limited size. */
import { Effect, Option, Schema } from "effect";
import { StepFailed } from "./failure";
import { StepError } from "./journal";
import { type EntryError, type EntryOutcome, MAX_ENTRY_VALUE_CHARS, VALUE_UNREADABLE } from "./protocol";

export const isJson = Schema.is(Schema.Json);

/** How a value gets into the journal, and back out of it. */
export interface SavedAs<A> {
  /** Checks the value as well, so it takes any: one that does not fit fails here. */
  readonly encode: <V>(value: V) => Effect.Effect<Schema.Json, StepError>;
  readonly decode: (saved: Schema.Json, name: string) => Effect.Effect<A, StepFailed>;
}

const notJson = (message: string) => new StepError({ signature: "value_not_json", message });
const unwritable = ({ message }: Schema.SchemaError) => notJson(`The value does not fit its schema: ${message}`);
/** A value from the journal that its schema refuses, under the name it is kept with. */
export const unreadable = (name: string, { message }: Schema.SchemaError) =>
  new StepFailed({ step: name, signature: VALUE_UNREADABLE, message: `"${name}" holds a value that does not fit its schema: ${message}` });

/** A schema that asks for no services, so that whoever has it can read and write its values. */
export interface Unaided {
  readonly DecodingServices: never;
  readonly EncodingServices: never;
}

export const savedWith = <S extends Schema.Constraint & Unaided>(schema: S): SavedAs<S["Type"]> => {
  const codec = Schema.toCodecJson(schema);
  const encode = Schema.encodeUnknownEffect(codec);
  const decode = Schema.decodeEffect(codec);
  return {
    encode: (value) => Effect.mapError(encode(value), unwritable),
    decode: (saved, name) => Effect.mapError(decode(saved), (error) => unreadable(name, error)),
  };
};

// The same for schemas that may ask for services, as those of `effect/workflow` may.
export const writtenAs = <S extends Schema.Top>(schema: S, value: S["Type"]): Effect.Effect<Schema.Json, StepError, S["EncodingServices"]> =>
  Effect.mapError(Schema.encodeEffect(Schema.toCodecJson(schema))(value), unwritable);
export const readFrom = <S extends Schema.Top>(schema: S, saved: Schema.Json, name: string): Effect.Effect<S["Type"], StepFailed, S["DecodingServices"]> =>
  Effect.mapError(Schema.decodeEffect(Schema.toCodecJson(schema))(saved), (error) => unreadable(name, error));

/** What most steps answer with, such as an agent's text. */
export const savedText = savedWith(Schema.String);

/** For a value that is kept and given back as the JSON it is. What its type cannot show, such as NaN, is checked here. */
export const savedJson: SavedAs<Schema.Json> = {
  encode: (value) => (isJson(value) ? Effect.succeed(value) : notJson("The value is not JSON. Give the workflow an `output` schema, or return plain data")),
  decode: (saved) => Effect.succeed(saved),
};

const wholeJson = Schema.decodeOption(Schema.fromJsonString(Schema.Json));
/**
 * The places in an answer that may hold its JSON, in their order. A model often wraps it in a sentence or a code
 * fence, where a footnote or a link has brackets too.
 */
export const jsonIn = (answer: string): readonly [string, ...ReadonlyArray<string>] => {
  const place = (open: string, close: string) => ({ start: answer.indexOf(open), end: answer.lastIndexOf(close) + 1 });
  const [first, second] = [place("{", "}"), place("[", "]")].filter(({ start, end }) => start >= 0 && end > start).sort((a, b) => a.start - b.start);
  if (!first) return [answer.replaceAll(/^\s*```\w*|```\s*$/g, "")];
  const text = answer.slice(first.start, first.end);
  // What is inside JSON that is whole is a part of the answer, and not the answer.
  return second && (second.end > first.end || Option.isNone(wholeJson(text))) ? [text, answer.slice(second.start, second.end)] : [text];
};

/** Why a value cannot be kept, if it cannot. */
const tooLarge = (value: Schema.Json): EntryError | undefined => {
  const size = JSON.stringify(value).length;
  return size <= MAX_ENTRY_VALUE_CHARS
    ? undefined
    : { signature: "value_too_large", message: `The value is ${size} characters as JSON; at most ${MAX_ENTRY_VALUE_CHARS} are kept. Put large output in a file` };
};

export const outcomeOf = (value: Schema.Json): EntryOutcome => {
  const error = tooLarge(value);
  return error ? { ok: false, error } : { ok: true, value };
};
