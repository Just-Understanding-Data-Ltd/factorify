/** What the text of some JSON holds: nothing when it is broken or of another shape. */
import { Schema } from "effect";

export const decodeJson = Schema.decodeOption(Schema.fromJsonString(Schema.Json));
export const decodeNames = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)));
