/** What a clean-up of a machine came to, as the event that writes it down says it. Safe in a browser. */
import { Schema } from "effect";
import { CleanupTrigger } from "@factorify/cleanup/plan";

/** Flat, as every event's payload is, and short. */
export const CleanupEndedSchema = Schema.Struct({
  host: Schema.String,
  trigger: CleanupTrigger,
  /** The status its run ended with. */
  status: Schema.String,
  /** Whether it was allowed to remove. */
  applied: Schema.Boolean,
  plannedCount: Schema.Finite,
  plannedBytes: Schema.Finite,
  removedCount: Schema.Finite,
  removedBytes: Schema.Finite,
  failed: Schema.Finite,
  /** Why nothing at all was removed, by a code; null when it was not refused. */
  refused: Schema.NullOr(Schema.String),
  /** What went wrong, in a sentence; null when nothing did. */
  why: Schema.NullOr(Schema.String),
  freeBytesBefore: Schema.NullOr(Schema.Finite),
  freeBytesAfter: Schema.NullOr(Schema.Finite),
  /** Why places stayed, each reason with how many. */
  kept: Schema.String,
  /** The rules that were only planned, as they were new. */
  firstLook: Schema.String,
  /** The new rules that it could not look with yet, as its plan or the rule was refused. */
  firstLookOwed: Schema.String,
  /** The fingerprints of the rules that it looked with, with a space between each two. */
  looked: Schema.String,
});
export type CleanupEnded = typeof CleanupEndedSchema.Type;
