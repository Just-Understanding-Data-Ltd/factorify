/** What a wait for a signal, a workflow or an arm takes, said as data, and whether a value that somebody gives fits that. */
import { Option, Result, Schema, SchemaRepresentation } from "effect";

/** The JSON Schema of a value (draft 2020-12), with the definitions it refers to. */
export const AcceptedValueSchema = Schema.Struct({
  schema: Schema.JsonObject,
  definitions: Schema.Record(Schema.String, Schema.JsonObject),
});
export type AcceptedValue = typeof AcceptedValueSchema.Type;

const decodeAccepted = Schema.decodeUnknownOption(AcceptedValueSchema);

/** What a schema accepts, or undefined when that cannot be said as JSON Schema. */
export const acceptedBy = <A, I>(schema: Schema.Codec<A, I>): AcceptedValue | undefined =>
  Option.getOrUndefined(Option.flatMap(Option.liftThrowable(() => Schema.toJsonSchemaDocument(schema))(), decodeAccepted));

const readFields = Schema.decodeUnknownOption(Schema.Struct({ properties: Schema.Record(Schema.String, Schema.Json) }));

/** The names of the fields that an object may have, as far as its JSON Schema lists them. */
export const fieldsOf = ({ schema }: AcceptedValue): ReadonlyArray<string> =>
  Option.match(readFields(schema), { onNone: () => [], onSome: ({ properties }) => Object.keys(properties) });

/**
 * Why a value does not fit what is accepted, or undefined when it fits as far as can be told here. JSON Schema says
 * less than the workflow's own schema, which has the last word: a value that is right must never be refused here.
 */
export const whyItDoesNotFit = ({ schema, definitions }: AcceptedValue, value: Schema.Json): string | undefined =>
  Option.getOrUndefined(
    Option.liftThrowable(() => {
      const accepted = SchemaRepresentation.fromJsonSchemaDocument(
        { dialect: "draft-2020-12", schema, definitions },
        {
          // A pattern from outside could keep the control plane busy for ever.
          patterns: "ignore",
          // Without its patterns a value may fit more than one of a choice, and what an object has too much is dropped before it is counted.
          onEnter: ({ oneOf, maxProperties: _most, propertyNames: _names, ...rest }) => (oneOf === undefined ? rest : { ...rest, anyOf: oneOf }),
        },
      );
      const read = Schema.decodeUnknownResult(Schema.toType(accepted))(value);
      return Result.isFailure(read) ? read.failure.message : undefined;
    })(),
  );
