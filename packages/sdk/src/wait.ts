/**
 * Waits: a run that waits is put down, and costs nothing until the answer comes. For a deadline, race a
 * wait with `sleep`; `Effect.sleep` and `Effect.timeout` between steps keep the run on its worker instead,
 * and fail it as stuck after an hour.
 */
import { Duration, Effect, type Schema } from "effect";
import type { AnyFactory, Factory } from "./factory";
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

interface ChildRun<I> {
  readonly title: string;
  readonly input: I;
  /** What the child does when this run ends first: "request_cancel", unless the control plane's settings say otherwise. */
  readonly parentClosePolicy?: ParentClosePolicy | undefined;
}
interface OfFactory<ArmName> {
  /** One of the factory's arms. Its bandit chooses one by default. */
  readonly arm?: ArmName | undefined;
}
/** For a workflow that is given without its factory. */
interface OfWorkflow {
  readonly factoryId: string;
  readonly armId?: string | undefined;
}

/** The id of a factory's arm. One that is not there is a mistake in the calling workflow. */
const armIdOf = ({ id, arms }: AnyFactory, arm: string | undefined): Effect.Effect<string | undefined> => {
  const found = arms.find(({ slug }) => slug === arm);
  return arm === undefined || found ? Effect.succeed(found?.id) : Effect.die(`The factory "${id}" has no arm "${arm}". Its arms: ${arms.map(({ slug }) => slug).join(", ") || "none"}`);
};

/**
 * Start a run of another factory, which any worker may take, and wait for what it produces:
 *
 *     const clip = yield* runChild("clip", clips, { title: "Opening", input: { scene: 1 }, arm: "warm" });
 *
 * Where only its workflow is at hand, name the factory: `runChild("clip", clip, { factoryId: "clips", title, input })`.
 */
export const runChild = <I, O, ArmName extends string | undefined = undefined>(
  name: string,
  child: Factory<I, O, Extract<ArmName, string>> | Workflow<I, O>,
  options: ChildRun<NoInfer<I>> & (undefined extends ArmName ? OfWorkflow : OfFactory<NoInfer<ArmName>>),
): Effect.Effect<O, StepFailed, WorkflowRun> => {
  const { arm, factoryId = child.name, armId }: Partial<OfWorkflow & OfFactory<string>> = options;
  const { title, parentClosePolicy } = options;
  const { workflow, of } =
    "workflow" in child
      ? { workflow: child.workflow, of: Effect.map(armIdOf(child, arm), (armId) => ({ factoryId: child.id, armId })) }
      : { workflow: child, of: Effect.succeed({ factoryId, armId }) };
  return Effect.gen(function* () {
    const run = yield* WorkflowRun;
    // An input its own schema refuses is a mistake in the calling workflow.
    const input = yield* Effect.orDie(workflow.input.encode(options.input));
    const value = yield* run.wait({ kind: "child", name, title, input, parentClosePolicy, ...(yield* of) });
    return yield* workflow.output.decode(value, name);
  });
};
