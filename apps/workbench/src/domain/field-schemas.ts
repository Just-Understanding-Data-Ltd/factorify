import { Schema } from "effect";

export const optStr = Schema.optional(Schema.String);
export const optNum = Schema.optional(Schema.Number);
export const optBool = Schema.optional(Schema.Boolean);
export const NullableString = Schema.NullOr(Schema.String);
export const NullableNumber = Schema.NullOr(Schema.Number);
