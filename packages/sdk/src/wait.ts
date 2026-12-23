/**
 * Waits: a run that waits is put down, and costs nothing until the answer comes. For a deadline, race a
 * wait with `sleep`; `Effect.sleep` and `Effect.timeout` between steps keep the run on its worker instead,
 * and fail it as stuck after an hour.
 */
import { Duration, Effect, type Schema } from "effect";
import type { StepFailed } from "./failure";
import { acceptedBy, type ParentClosePolicy, type ReviewValue, ReviewValueSchema } from "./protocol";
import { WorkflowRun } from "./runtime";
import { savedWith } from "./values";
import type { Workflow } from "./workflow";

const reviews = savedWith(ReviewValueSchema);

/**
 * Wait for a person to approve, or for the factory's rule to do so. A reviewer who sends the run back
 * restarts it from a step: `rewindTo`, unless they name another. What the review page asked for besides
 * the verdict is in `data`; nothing is, when the review passed by itself.
 */
export const humanReview = (
  name: string,
  options: {
    readonly rewindTo?: string | undefined;
    /** What the reviewer is asked to look at. */
    readonly show?: Schema.Json | undefined;
    /** The review page to show it on: `review/<page>.ts` of a vertical. The factory's own by default. */
    readonly page?: string | undefined;
  } = {},
): Effect.Effect<ReviewValue, StepFailed, WorkflowRun> =>
  WorkflowRun.use((run) => run.wait({ kind: "review", name, ...options })).pipe(Effect.flatMap((value) => reviews.decode(value, name)));

/** Wait for some time, which passes even while no worker holds the run. */
export const sleep = (name: string, duration: Duration.Input): Effect.Effect<void, never, WorkflowRun> =>
  WorkflowRun.use((run) => run.wait({ kind: "timer", name, durationMs: Duration.toMillis(duration) })).pipe(Effect.orDie, Effect.asVoid);

/**
 * Wait for a value that someone sends to the run under this name. One that is seen not to fit the schema is
 * refused to whoever sends it. What the schema checks with code of its own is seen only here, and fails the wait.
 */
export const waitForSignal = <A, I>(name: string, schema: Schema.Codec<A, I>): Effect.Effect<A, StepFailed, WorkflowRun> =>
  WorkflowRun.use((run) => run.wait({ kind: "signal", name, accepts: acceptedBy(schema) })).pipe(Effect.flatMap((value) => savedWith(schema).decode(value, name)));

/** Start a run of another factory, which any worker may take, and wait for what it produces. */
export const runChild = <I, O>(
  name: string,
  workflow: Workflow<I, O>,
  options: {
    readonly factoryId: string;
    readonly title: string;
    readonly input: I;
    readonly armId?: string | undefined;
    /** What the child does when this run ends first: "request_cancel", unless the control plane's settings say otherwise. */
    readonly parentClosePolicy?: ParentClosePolicy | undefined;
  },
): Effect.Effect<O, StepFailed, WorkflowRun> =>
  Effect.gen(function* () {
    const run = yield* WorkflowRun;
    // An input its own schema refuses is a mistake in the calling workflow.
    const input = yield* Effect.orDie(workflow.input.encode(options.input));
    const value = yield* run.wait({ ...options, kind: "child", name, input });
    return yield* workflow.output.decode(value, name);
  });
