/** Values as the journal keeps them: JSON, of a limited size. */
import { Effect, Schema } from "effect";
import { StepFailed } from "./failure";
import { StepError } from "./journal";
import { type EntryError, type EntryOutcome, MAX_ENTRY_VALUE_CHARS } from "./protocol";

export const isJson = Schema.is(Schema.Json);

/** How a value gets into the journal, and back out of it. */
export interface SavedAs<A> {
  /** Checks the value as well, so it takes any: one that does not fit fails here. */
  readonly encode: <V>(value: V) => Effect.Effect<Schema.Json, StepError>;
  readonly decode: (saved: Schema.Json, name: string) => Effect.Effect<A, StepFailed>;
}

const notJson = (message: string) => new StepError({ signature: "value_not_json", message });

export const savedWith = <A, I>(schema: Schema.Codec<A, I>): SavedAs<A> => {
  const codec = Schema.toCodecJson(schema);
  const encode = Schema.encodeUnknownEffect(codec);
  const decode = Schema.decodeEffect(codec);
  return {
    encode: (value) => Effect.mapError(encode(value), (error) => notJson(`The value does not fit its schema: ${error.message}`)),
    decode: (saved, name) =>
      Effect.mapError(
        decode(saved),
        (error) => new StepFailed({ step: name, signature: "value_unreadable", message: `"${name}" holds a value that does not fit its schema: ${error.message}` }),
      ),
  };
};

/** What most steps answer with, such as an agent's text. */
export const savedText = savedWith(Schema.String);

/** For a value that is kept and given back as the JSON it is. What its type cannot show, such as NaN, is checked here. */
export const savedJson: SavedAs<Schema.Json> = {
  encode: (value) => (isJson(value) ? Effect.succeed(value) : notJson("The value is not JSON. Give the workflow an `output` schema, or return plain data")),
  decode: (saved) => Effect.succeed(saved),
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
