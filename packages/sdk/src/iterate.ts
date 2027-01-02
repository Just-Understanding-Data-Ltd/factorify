/**
 * Replay-safe workflow iteration primitives: repeat any sequence of activities with `minSteps`, `maxSteps`,
 * `minDurationSec` and `maxDurationSec`, injecting a steering prompt whenever the loop continues.
 */
import { Clock, Effect } from "effect";

/** Why `iterate` is starting another iteration instead of stopping. */
export type SteerReason = "min_steps" | "min_duration" | "continue";

/** What one iteration of `iterate` returns. */
export interface IterationOutcome<State> {
  /** State produced by this iteration (for example: latest draft, agent thread, score). */
  readonly state: State;
  /** Active seconds spent inside this iteration's activities (measured with `timed`). Defaults to `0`. */
  readonly workedSec?: number | undefined;
  /** Whether the work wants to stop here. Ignored until `minSteps` and `minDurationSec` are both met. */
  readonly done?: boolean | undefined;
}

/** Passed to `steer` before each follow-up iteration so the workflow can inject a prompt and steer the conversation. */
export interface SteerContext<State> {
  /** 1-based number of the iteration that just finished. */
  readonly step: number;
  /** 1-based number of the iteration about to run (`step + 1`). */
  readonly nextStep: number;
  /** State returned by the iteration that just finished. */
  readonly state: State;
  /** Cumulative active seconds across iterations `1..step`. */
  readonly elapsedSec: number;
  /** `min_steps` or `min_duration` when `done: true` was returned early, otherwise `continue`. */
  readonly reason: SteerReason;
}

/** Context passed into each follow-up iteration (`step >= 2`) of `iterate`. */
export interface NextIterationContext<State> {
  /** 1-based iteration number (`2`, `3`, ...). */
  readonly step: number;
  /** State returned by the previous iteration. */
  readonly state: State;
  /** Cumulative active seconds reported by earlier iterations (replay-safe). */
  readonly elapsedSec: number;
  /** Steering prompt returned by `steer` (or a default continuation prompt when `steer` is omitted). */
  readonly prompt: string;
}

/** Configuration accepted by `iterate`. */
export interface IterateOptions<State, E1 = never, R1 = never, E2 = never, R2 = never> {
  /** Minimum iterations to run before `done: true` can stop the loop (clamped to at least 1). Default: `1`. */
  readonly minSteps?: number | undefined;
  /** Hard upper bound on iterations (whole number >= 1). */
  readonly maxSteps: number;
  /** Minimum cumulative `workedSec` required before `done: true` can stop the loop. */
  readonly minDurationSec?: number | undefined;
  /** Stop once cumulative `workedSec` reaches or exceeds this limit (once `minSteps` is met). */
  readonly maxDurationSec?: number | undefined;
  /** Runs iteration 1 (for example: initial prompt on a fresh agent thread). */
  readonly start: () => Effect.Effect<IterationOutcome<State>, E1, R1>;
  /**
   * Called whenever the loop continues. Its return value is passed as `prompt` to `next` so the workflow can reprompt
   * the same agent thread when it stops before `minSteps` or `minDurationSec` or still needs work.
   */
  readonly steer?: ((ctx: SteerContext<NoInfer<State>>) => string) | undefined;
  /** Runs iterations `2..maxSteps` with the previous `state` and steering `prompt`. Defaults to calling `start()`. */
  readonly next?: ((ctx: NextIterationContext<NoInfer<State>>) => Effect.Effect<IterationOutcome<State>, E2, R2>) | undefined;
}

/** Final outcome of `iterate`. */
export interface IterateResult<State> {
  /** State from the final iteration. */
  readonly state: State;
  /** States from every iteration in order (`1..steps`). */
  readonly history: ReadonlyArray<State>;
  /** Total iterations executed. */
  readonly steps: number;
  /** Total cumulative `workedSec` across all iterations. */
  readonly elapsedSec: number;
  /** Why the loop ended. */
  readonly stoppedBy: "done" | "max_steps" | "max_duration";
}

type LoopDecision =
  | { readonly _tag: "stop"; readonly stoppedBy: IterateResult<never>["stoppedBy"] }
  | { readonly _tag: "steer"; readonly reason: SteerReason };

const decideNext = (
  step: number,
  elapsedSec: number,
  done: boolean,
  bounds: {
    readonly minSteps: number;
    readonly maxSteps: number;
    readonly minDurationSec: number;
    readonly maxDurationSec: number | undefined;
  },
): LoopDecision => {
  if (step >= bounds.maxSteps) return { _tag: "stop", stoppedBy: "max_steps" };
  if (step < bounds.minSteps) return { _tag: "steer", reason: done ? "min_steps" : "continue" };
  if (bounds.maxDurationSec !== undefined && elapsedSec >= bounds.maxDurationSec) {
    return { _tag: "stop", stoppedBy: "max_duration" };
  }
  if (elapsedSec < bounds.minDurationSec) return { _tag: "steer", reason: done ? "min_duration" : "continue" };
  if (done) return { _tag: "stop", stoppedBy: "done" };
  return { _tag: "steer", reason: "continue" };
};

const defaultSteer = <State>({ step, reason, elapsedSec }: SteerContext<State>): string => {
  if (reason === "min_steps") return `Continue refining (completed step ${step}).`;
  if (reason === "min_duration") return `Continue refining (${Math.floor(elapsedSec / 60)}m elapsed).`;
  return `Continue from step ${step}.`;
};

/**
 * Measures how many active seconds an Effect took inside an activity (using Effect's Clock, so `TestClock` works in tests).
 * Return the measured `workedSec` in your activity's result so `iterate` tracks elapsed time deterministically across replays.
 */
export const timed = <A, E, R>(
  work: Effect.Effect<A, E, R>,
): Effect.Effect<{ readonly value: A; readonly workedSec: number }, E, R> =>
  Effect.gen(function* () {
    const started = yield* Clock.currentTimeMillis;
    const value = yield* work;
    const ended = yield* Clock.currentTimeMillis;
    return { value, workedSec: Math.max(0, (ended - started) / 1000) };
  });

/**
 * Repeats a workflow iteration with `minSteps`, `maxSteps`, `minDurationSec` and `maxDurationSec`, calling `steer` to inject
 * a follow-up prompt whenever another pass is needed. Replay-safe: never reads the wall clock between activities.
 *
 * @example
 * ```ts
 * const refined = yield* iterate({
 *   minSteps: 3,
 *   maxSteps: 8,
 *   minDurationSec: 30 * 60,
 *   start: () => askWriter(1, initialBrief, { agent: Writer }),
 *   steer: ({ step, elapsedSec, reason }) =>
 *     reason === "min_steps"
 *       ? `Pass ${step} finished too early. Attack your weakest scene and rewrite.`
 *       : `Only ${Math.floor(elapsedSec / 60)}m spent. Push deeper and rewrite.`,
 *   next: ({ step, state, prompt }) =>
 *     askWriter(step, prompt, state.thread ? { thread: state.thread } : { agent: Writer }),
 * });
 * ```
 */
export const iterate = <State, E1 = never, R1 = never, E2 = never, R2 = never>(
  options: IterateOptions<State, E1, R1, E2, R2>,
): Effect.Effect<IterateResult<State>, E1 | E2, R1 | R2> =>
  Effect.gen(function* () {
    if (!Number.isInteger(options.maxSteps) || options.maxSteps < 1) {
      return yield* Effect.die(`iterate: maxSteps must be an integer >= 1 (got ${options.maxSteps})`);
    }
    const bounds = {
      minSteps: Math.max(1, options.minSteps ?? 1),
      maxSteps: options.maxSteps,
      minDurationSec: Math.max(0, options.minDurationSec ?? 0),
      maxDurationSec: options.maxDurationSec,
    };

    const history: Array<State> = [];
    let outcome: IterationOutcome<State> = yield* options.start();
    history.push(outcome.state);
    let elapsedSec = Math.max(0, outcome.workedSec ?? 0);

    for (let step = 1; ; step++) {
      const decision = decideNext(step, elapsedSec, outcome.done ?? false, bounds);
      if (decision._tag === "stop") {
        return {
          state: outcome.state,
          history,
          steps: step,
          elapsedSec,
          stoppedBy: decision.stoppedBy,
        };
      }

      const nextStep = step + 1;
      const steer = options.steer ?? defaultSteer;
      const prompt = steer({
        step,
        nextStep,
        state: outcome.state,
        elapsedSec,
        reason: decision.reason,
      });
      outcome = options.next
        ? yield* options.next({ step: nextStep, state: outcome.state, elapsedSec, prompt })
        : yield* options.start();

      history.push(outcome.state);
      elapsedSec += Math.max(0, outcome.workedSec ?? 0);
    }
  });
