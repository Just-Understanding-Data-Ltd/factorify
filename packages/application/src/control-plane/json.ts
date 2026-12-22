import { Schema } from "effect";

/** The JSON a text holds, or none. */
export const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

export const isJsonObject = Schema.is(Schema.JsonObject);
