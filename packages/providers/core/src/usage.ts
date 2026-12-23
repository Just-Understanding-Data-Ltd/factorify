/** What an agent used, as data that a worker stores and sends on. */
import { Schema } from "effect";

const Count = Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)));

/** Tokens, each in one kind only, because every kind has a price of its own. */
export const TokensByKindSchema = Schema.Struct({
  /** Sent to the model, and neither read from its cache nor written to it. */
  input: Count,
  cacheRead: Count,
  cacheWrite: Count,
  /** What the model wrote, with what it thought. */
  output: Count,
});
export type TokensByKind = typeof TokensByKindSchema.Type;

/** What a conversation has come to since it began, by its agent's own count. */
export const ConversationTotalSchema = Schema.Struct({ costUsd: Count, tokens: TokensByKindSchema });
export type ConversationTotal = typeof ConversationTotalSchema.Type;

export const tokensInAll = ({ input, cacheRead, cacheWrite, output }: TokensByKind): number => input + cacheRead + cacheWrite + output;
