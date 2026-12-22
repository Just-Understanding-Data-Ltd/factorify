/** Calls to a service, for a provider that has no program to run. */
import { Effect, Schema } from "effect";
import type { TurnFailure } from "./contract";
import { turnFailure } from "./failure";

const hasCode = Schema.is(Schema.Struct({ cause: Schema.Struct({ code: Schema.String }) }));

/** The service could not be reached, or stopped answering. fetch itself says only that it failed; its cause has a code that says why. */
export const requestError = <E>(cause: E): TurnFailure =>
  turnFailure("failed", `Request failed: ${cause instanceof Error ? cause.message : String(cause)}${hasCode(cause) ? ` (${cause.cause.code})` : ""}`, { retryable: true });

export const textOf = (response: Response): Effect.Effect<string, TurnFailure> => Effect.tryPromise({ try: () => response.text(), catch: requestError });

/** Aborting also ends an answer that is still being read. */
export const abortable = <A, E>(use: (signal: AbortSignal) => Effect.Effect<A, E>): Effect.Effect<A, E> =>
  Effect.acquireUseRelease(
    Effect.sync(() => new AbortController()),
    (stop) => use(stop.signal),
    (stop) => Effect.sync(() => stop.abort()),
  );

/** What a line of server-sent events carries; undefined for blank lines and comments. */
export const eventData = (line: string): string | undefined => /^data:\s*(.+)$/.exec(line)?.[1]?.trim();
