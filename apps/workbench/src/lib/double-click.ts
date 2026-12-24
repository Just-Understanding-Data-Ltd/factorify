/**
 * What takes the pressed button away often puts another in its place: Approve for the next run, or Resume for Pause.
 * The second click of a double click would then approve what nobody has seen, or undo the first.
 */
import { Context, type Duration, Effect } from "effect";

/** The time from the first click to the second, and some more. */
export const DOUBLE_CLICK = "400 millis";

/** The least time that such a command takes. Its page takes no other press while it is under way. */
export const LeastTime = Context.Reference<Duration.Input>("workbench/LeastTime", { defaultValue: () => DOUBLE_CLICK });

/** Reports a success no sooner than a double click is over. */
export const outlastsDoubleClick = <A, E>(command: Effect.Effect<A, E>): Effect.Effect<A, E> =>
  Effect.flatMap(LeastTime, (time) => Effect.map(Effect.all([command, Effect.sleep(time)], { concurrency: "unbounded" }), ([answer]) => answer));
