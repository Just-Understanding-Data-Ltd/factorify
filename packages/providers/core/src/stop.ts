import { Effect } from "effect";
import type { TurnFailure } from "./contract";
import { turnFailure } from "./failure";

/** A stopped program gets SIGTERM, then SIGKILL this long after if it is still running. */
export const AGENT_KILL_GRACE_MS = 5_000;

/**
 * Spawns an attempt's agent process only if its abort signal has not fired, and ties a later
 * abort to stopping it. The check, the spawn and the listener run in one synchronous step, so no
 * abort can land between them: an abort before the spawn means nothing starts (the caller reports
 * the attempt as lease lost), and an abort after it always reaches the process. Call release once
 * the process has ended.
 */
export const spawnUnlessAborted = <P>(
  signal: AbortSignal | undefined,
  spawn: () => P,
  stop: (process: P) => void,
): { readonly process: P; readonly release: () => void } | undefined => {
  if (signal?.aborted) return undefined;
  const process = spawn();
  const onAbort = () => stop(process);
  signal?.addEventListener("abort", onAbort, { once: true });
  return { process, release: () => signal?.removeEventListener("abort", onAbort) };
};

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
