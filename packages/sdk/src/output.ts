/** What a workflow makes: the types of its text and of its files, said in its `output` and read from there. */
import { Option, Schema } from "effect";
import type { AcceptedValue } from "./accepted-value";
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

const Typed = Schema.Struct({
  contentMediaType: Schema.optionalKey(Schema.String),
  properties: Schema.optionalKey(Schema.Struct({ mimeType: Schema.optionalKey(Schema.Struct({ enum: Schema.optionalKey(Schema.Array(Schema.String)) })) })),
});
const readTyped = Schema.decodeUnknownOption(Typed);
const readChoice = Schema.decodeUnknownOption(Schema.Struct({ anyOf: Schema.Array(Schema.Json) }));

/** The types an output names, as its JSON Schema says them. Empty when it names none. */
export const typesNamedBy = ({ schema }: AcceptedValue): { readonly text: ReadonlyArray<string>; readonly files: ReadonlyArray<string> } => {
  const parts = Option.match(readChoice(schema), { onNone: () => [schema], onSome: ({ anyOf }) => anyOf }).flatMap((part) => Option.toArray(readTyped(part)));
  return {
    text: parts.flatMap(({ contentMediaType }) => contentMediaType ?? []),
    files: parts.flatMap(({ properties }) => properties?.mimeType?.enum ?? []),
  };
};
