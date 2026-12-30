/** What `step`, `agent` and `judge` make: an Activity of `effect/workflow`, so whatever that has for one works on them too. */
import { Cause, Context, type Duration, Effect, Schedule, type Schema } from "effect";
import { AiError } from "effect/ai";
import { Activity } from "effect/workflow";
import type { Agent } from "./agent";
import { stepErrorOf } from "./agent-model";
import { Asks, Needs, Timeout } from "./annotations";
import { describeFailure, isNeedy, isRetryable, StepFailed } from "./failure";
import { StepError } from "./journal";
import { inStep } from "./runtime";
import type { Whom } from "./settings";
import { savedWith, type Unaided } from "./values";

export interface StepOptions {
  /** Capabilities the worker must have, such as "gpu", and agents the handler asks. */
  readonly needs?: ReadonlyArray<string | Agent> | undefined;
  /**
   * How long the handler may take, not counting the wait for room: 24 hours by default. After that it is stopped, and
   * tried again. Each agent, command and media job in it may take what is left of that time, or its own `timeoutSec`
   * when that is shorter. How an agent, a media job or a command that `spends` ends when its time is up decides whether
   * the step is tried again, so that this call is not paid for twice.
   * Without a timeout a command and a media job may take 1 hour and an agent 15 minutes, unless they have a
   * `timeoutSec`. Give a step that calls a service a short timeout.
   */
  readonly timeout?: Duration.Input | undefined;
}

/** What is told of any failure of a handler, and what the platform is to do about it. */
const toldOf = <E>(cause: Cause.Cause<E>) => {
  const aiError = cause.reasons.find((reason) => Cause.isFailReason(reason) && AiError.isAiError(reason.error));
  if (aiError !== undefined && Cause.isFailReason(aiError) && AiError.isAiError(aiError.error)) {
    const mapped = stepErrorOf(aiError.error);
    return {
      signature: mapped.signature,
      message: mapped.message,
      ...(mapped.retryable === undefined ? {} : { retryable: mapped.retryable }),
      ...(mapped.needs === undefined ? {} : { needs: mapped.needs }),
    };
  }
  const retryable = cause.reasons.some((reason) => Cause.isFailReason(reason) && isRetryable(reason.error));
  const needs = cause.reasons.flatMap((reason) => (Cause.isFailReason(reason) && isNeedy(reason.error) ? reason.error.needs : []));
  return { ...describeFailure(cause), ...(retryable ? { retryable } : {}), ...(needs.length > 0 ? { needs } : {}) };
};
/**
 * Any failure as the kind that `command` and `askAgent` fail with, for an Activity that has only that one in its `error`:
 * `execute: work.pipe(Effect.catchCause(asStepError))`. A failure keeps its `_tag` as the signature, and whether it is `retryable`.
 */
export const asStepError = <E>(cause: Cause.Cause<E>): Effect.Effect<never, StepError> => new StepError(toldOf(cause));

interface Made<Success> extends StepOptions {
  readonly success: Success;
  readonly asks?: Whom<Agent> | undefined;
}

export const makeStep = <Success extends Schema.Constraint & Unaided, E, R>(name: string, { success, needs = [], timeout, asks }: Made<Success>, handler: Effect.Effect<Success["Type"], E, R>) =>
  Activity.make({
    name,
    success,
    error: StepFailed,
    execute: inStep(
      handler.pipe(
        // Effect would call one that does not fit a defect, and not say of what.
        Effect.tap(savedWith(success).encode),
        Effect.catchCause((cause) => Effect.fail(new StepFailed({ ...toldOf(cause), step: name }))),
      ),
    ),
    // A handler that interrupts itself has failed. Nothing says that it would do otherwise the next time.
    interruptRetryPolicy: Schedule.recurs(0),
    annotations: Context.make(Needs, needs).pipe(Context.add(Asks, asks), Context.add(Timeout, timeout)),
  });
