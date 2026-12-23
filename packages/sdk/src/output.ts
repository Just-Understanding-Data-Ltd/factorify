/** What a workflow makes: the types of its text and of its files, said in its `output` and read from there. */
import { Option, Schema } from "effect";
import { type AcceptedValue, alternativesOf } from "./accepted-value";
import type { CommonFileType } from "./file-types";
import { type Artifact, ArtifactSchema } from "./protocol";

/** A type of file. An editor suggests the common ones; any other `kind/format` will do too. */
type FileType = CommonFileType | (`${string}/${string}` & Record<never, never>);

/** Text of a type of its own, for a workflow's `output`: `TextOf("text/csv")`. Text without one is kept as Markdown. */
export const TextOf = (type: Extract<CommonFileType, `text/${string}`> | (`${"text" | "application"}/${string}` & Record<never, never>)) =>
  Schema.String.annotate({ contentMediaType: type });

/** A published file of one of these types, for a workflow's `output`: `FileOf("video/mp4")`. A run that ends with another one fails. */
export const FileOf = (type: FileType, ...others: ReadonlyArray<FileType>): Schema.Codec<Artifact> => {
  const mimeType: Schema.Codec<string> = others.length > 0 ? Schema.Literals([type, ...others]) : Schema.Literal(type);
  return Schema.Struct({ ...ArtifactSchema.fields, mimeType });
};

const readText = Schema.decodeUnknownOption(Schema.Struct({ type: Schema.Literal("string"), contentMediaType: Schema.optionalKey(Schema.String) }));
/** A published file, by the fields it has. */
const readFile = Schema.decodeUnknownOption(
  Schema.Struct({ properties: Schema.Struct({ uri: Schema.Json, sha256: Schema.Json, mimeType: Schema.Struct({ enum: Schema.optionalKey(Schema.Array(Schema.String)) }) }) }),
);

const isNothing = Schema.is(Schema.Struct({ type: Schema.Literal("null") }));

/** What can come out, one by one: text, a file, or neither. A run that ends with null has no result that is kept. */
const partsOf = (output: AcceptedValue) =>
  alternativesOf(output).flatMap((part) =>
    isNothing(part) ? [] : { text: Option.getOrUndefined(readText(part)), file: Option.getOrUndefined(readFile(part))?.properties.mimeType },
  );

/** The type that an output names: of its text, which needs a file to be kept in, or else of its file. */
export const typeNamedBy = (output: AcceptedValue): string | undefined => {
  const parts = partsOf(output);
  const [type] = [...parts.flatMap(({ text }) => text?.contentMediaType ?? []), ...parts.flatMap(({ file }) => file?.enum ?? [])];
  return type;
};

/** The types that a result can have, where text is kept as `textType` and what is neither text nor a file as JSON. None for a file whose type is left open. */
export const resultTypes = (output: AcceptedValue, textType: string): ReadonlyArray<string> => [
  ...new Set(partsOf(output).flatMap(({ text, file }) => (text ? [textType] : file ? (file.enum ?? []) : ["application/json"]))),
];
