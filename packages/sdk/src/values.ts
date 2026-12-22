/** Values as the journal keeps them: JSON, of a limited size. */
import { Effect, Schema } from "effect";
import { StepFailed } from "./failure";
import { StepError } from "./journal";
import { type EntryError, type EntryOutcome, MAX_ENTRY_VALUE_CHARS } from "./protocol";

export const isJson = Schema.is(Schema.Json);

/** How a value gets into the journal, and back out of it. */
export interface SavedAs<A> {
  readonly encode: (value: A) => Effect.Effect<Schema.Json, StepError>;
  readonly decode: (saved: Schema.Json, name: string) => Effect.Effect<A, StepFailed>;
}

const notJson = (message: string) => new StepError({ signature: "value_not_json", message });

export const savedWith = <A, I>(schema: Schema.Codec<A, I>): SavedAs<A> => {
  const codec = Schema.toCodecJson(schema);
  const encode = Schema.encodeEffect(codec);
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

/** What came back is what was saved, and that was an `A` that is JSON. */
const isUnchanged = <A>(_saved: A | Schema.Json): _saved is A => true;

/** For a value that is JSON already. The compiler has checked its type; what a type cannot show, such as NaN, is checked here. */
export const savedAsIs = <A>(): SavedAs<A> => ({
  encode: (value) =>
    isJson(value) ? Effect.succeed(value) : notJson("The value is not JSON. Give the step a `success` schema, or return plain data"),
  decode: (saved) => (isUnchanged<A>(saved) ? Effect.succeed(saved) : Effect.die("unreachable")),
});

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
