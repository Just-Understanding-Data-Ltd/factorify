import { Effect, Schema } from "effect";

export const optStr = Schema.optional(Schema.String);
export const optNum = Schema.optional(Schema.Number);
export const optBool = Schema.optional(Schema.Boolean);
export const NullableString = Schema.NullOr(Schema.String);

/**
 * A part of a component's state that only the answer to a request ends. The browser's history leaves it out, so whoever
 * goes back to the page finds `idle` there: the answer never reaches that page, and it would wait for it for ever.
 */
export const untilAnswered = <Field extends Schema.Constraint>(field: Field, idle: Field["Type"]) =>
  Schema.withDecodingDefaultTypeKey<Field>(Effect.succeed(idle), { encodingStrategy: "omit" })(field);

/** Whether an answer is awaited. */
export const Busy = untilAnswered(Schema.Boolean, false);
