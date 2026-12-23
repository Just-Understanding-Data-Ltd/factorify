import { Effect } from "effect";
import type { TurnFailure } from "./contract";
import { turnFailure } from "./failure";

/** A stopped program gets SIGTERM, then SIGKILL this long after if it is still running. */
export const AGENT_KILL_GRACE_MS = 5_000;

/** Ends when the signal fires, or at once when it has. */
export const untilAborted = (signal: AbortSignal): Effect.Effect<void> =>
  Effect.callback((resume) => {
    const stop = () => resume(Effect.void);
    if (signal.aborted) {
      stop();
      return undefined;
    }
    signal.addEventListener("abort", stop, { once: true });
    return Effect.sync(() => signal.removeEventListener("abort", stop));
  });

/** Run a turn until it ends, its time is up or the signal fires. A turn whose signal has fired never starts. */
export const boundedTurn = <A>(
  turn: Effect.Effect<A, TurnFailure>,
  { timeoutMs, signal }: { readonly timeoutMs: number; readonly signal?: AbortSignal | undefined },
): Effect.Effect<A, TurnFailure> => {
  const timed = turn.pipe(
    Effect.timeoutOrElse({
      duration: timeoutMs,
      orElse: () => Effect.fail(turnFailure("timed_out", `The agent did not finish within ${Math.round(timeoutMs / 1000)} seconds`)),
    }),
  );
  if (signal === undefined) return timed;
  const stopped = Effect.andThen(untilAborted(signal), Effect.fail(turnFailure("interrupted", "The turn was stopped")));
  return Effect.raceFirst(stopped, timed);
};
