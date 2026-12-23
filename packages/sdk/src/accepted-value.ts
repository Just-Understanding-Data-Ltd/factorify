/** What a wait for a signal, a workflow or an arm takes, said as data, and whether a value that somebody gives fits that. */
import { Option, Result, Schema, SchemaIssue, SchemaRepresentation } from "effect";

/** The JSON Schema of a value (draft 2020-12), with the definitions it refers to. */
export const AcceptedValueSchema = Schema.Struct({
  schema: Schema.JsonObject,
  definitions: Schema.Record(Schema.String, Schema.JsonObject),
});
export type AcceptedValue = typeof AcceptedValueSchema.Type;

/** What a workflow says of its runs and of its arms. What it does not say, or JSON Schema cannot, is left out. */
export const WorkflowSchemasSchema = Schema.Struct({
  /** What a run is given. */
  input: Schema.optional(AcceptedValueSchema),
  /** What a run answers with. */
  output: Schema.optional(AcceptedValueSchema),
  /** What an arm can set. */
  settings: Schema.optional(AcceptedValueSchema),
});
export type WorkflowSchemas = typeof WorkflowSchemasSchema.Type;

const decodeAccepted = Schema.decodeUnknownOption(AcceptedValueSchema);

/** What a schema accepts, or undefined when that cannot be said as JSON Schema. */
export const acceptedBy = <A, I>(schema: Schema.Codec<A, I>): AcceptedValue | undefined =>
  Option.getOrUndefined(Option.flatMap(Option.liftThrowable(() => Schema.toJsonSchemaDocument(schema))(), decodeAccepted));

/** The schema of the value itself: one that has an identifier only refers to its definition. */
const itself = ({ schema, definitions }: AcceptedValue): Schema.JsonObject =>
  (typeof schema.$ref === "string" ? definitions[schema.$ref.replace("#/$defs/", "")] : undefined) ?? schema;

const readFields = Schema.decodeUnknownOption(
  Schema.Struct({ properties: Schema.Record(Schema.String, Schema.JsonObject), required: Schema.optionalKey(Schema.Array(Schema.String)) }),
);

interface Field {
  readonly name: string;
  readonly schema: Schema.JsonObject;
  readonly isRequired: boolean;
}

/** The fields of an object, as far as its JSON Schema lists them. */
export const fieldsOf = (accepted: AcceptedValue): ReadonlyArray<Field> =>
  Option.match(readFields(itself(accepted)), {
    onNone: () => [],
    onSome: ({ properties, required = [] }) =>
      Object.entries(properties).map(([name, schema]) => ({ name, schema: itself({ ...accepted, schema }), isRequired: required.includes(name) })),
  });

const readChoice = Schema.decodeUnknownOption(Schema.Struct({ anyOf: Schema.Array(Schema.JsonObject) }));
const oneByOne = (schema: Schema.JsonObject): ReadonlyArray<Schema.JsonObject> =>
  Option.match(readChoice(schema), { onNone: () => [schema], onSome: ({ anyOf }) => anyOf.flatMap(oneByOne) });
/** The words that stand for numbers which JSON lacks. */
const standsForNumbers = Schema.is(Schema.Struct({ enum: Schema.Array(Schema.Literals(["Infinity", "-Infinity", "NaN"])) }));

/** What a value may be, one by one where that is a choice. */
export const alternativesOf = (accepted: AcceptedValue): ReadonlyArray<Schema.JsonObject> =>
  oneByOne(itself(accepted))
    .map((schema) => itself({ ...accepted, schema }))
    .filter((schema) => !standsForNumbers(schema));

/** An object of which no field is known, as Effect says it: anything but null. */
const isBare = Schema.is(Schema.Struct({ not: Schema.Struct({ type: Schema.Literal("null") }) }));

/** What is accepted as one JSON Schema that stands by itself, for whoever reads it. */
export const jsonSchemaOf = ({ schema: { not, ...schema }, definitions }: AcceptedValue): Schema.JsonObject => ({
  ...(isBare({ not }) ? { type: "object" } : not === undefined ? {} : { not }),
  ...schema,
  ...(Object.keys(definitions).length > 0 ? { $defs: definitions } : {}),
});

/** What is accepted of an object as long as fields may still be missing. */
export const inPart = (accepted: AcceptedValue): AcceptedValue => {
  const { required: _required, ...schema } = itself(accepted);
  return { ...accepted, schema };
};

const places = SchemaIssue.makeFormatterStandardSchemaV1();
/** The most faults of one value that are told at once. */
const MAX_FAULTS = 5;
/** What JSON writes for the numbers that it lacks. A schema that allows them asks for these words, and nobody means them. */
const ODD_NUMBERS = /(?:number \| )?"Infinity" \| "-Infinity" \| "NaN"/;

/** What a schema says is wrong with a value, on one line. */
export const faultsOf = ({ issue }: Schema.SchemaError): string => {
  const faults = places(issue).issues.map(({ message, path = [] }) => {
    const place = path.length > 0 ? ` at [${path.map((key) => JSON.stringify(key)).join("][")}]` : "";
    return `${message.replace(ODD_NUMBERS, "number")}${place}`;
  });
  return [...faults.slice(0, MAX_FAULTS), ...(faults.length > MAX_FAULTS ? [`and ${faults.length - MAX_FAULTS} more`] : [])].join(", ");
};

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
      const read = Schema.decodeUnknownResult(Schema.toType(accepted), { errors: "all" })(value);
      return Result.isFailure(read) ? faultsOf(read.failure) : undefined;
    })(),
  );
