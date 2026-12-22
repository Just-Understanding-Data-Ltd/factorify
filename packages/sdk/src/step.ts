/** Steps: the work a workflow does, each done once and remembered under its name. */
import { Cause, Effect, Option, Schema, type Scope } from "effect";
import { type Agent, type AgentQuestion, askAgent, capabilitiesFor } from "./agent";
import { describeFailure, type StepFailed } from "./failure";
import { type CommandRun, StepError } from "./journal";
import type { Artifact } from "./protocol";
import { StepContext, WorkflowRun } from "./runtime";
import { type SavedAs, savedAsIs, savedWith } from "./values";

/** What does a step's work. It may use `StepContext`, and resources that are released when the step ends. */
export type StepHandler<A, E> = Effect.Effect<A, E, StepContext | Scope.Scope>;

export interface StepOptions {
  /** Capabilities the worker must have, such as "gpu", and agents the handler asks. */
  readonly needs?: ReadonlyArray<string | Agent> | undefined;
}

const isRetryable = Schema.is(Schema.Struct({ retryable: Schema.Literal(true) }));

/** Any failure of a handler, as the one kind the engine knows. A bare interrupt stays one. */
const asStepError = <E>(cause: Cause.Cause<E>): Effect.Effect<never, StepError> => {
  if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
  const retryable = cause.reasons.some((reason) => Cause.isFailReason(reason) && isRetryable(reason.error));
  return new StepError({ ...describeFailure(cause), retryable });
};

/**
 * Do something once. A finished step answers with what it produced instead of running again, however
 * often the workflow is called. The value must be JSON unless a `success` schema says how to keep it.
 * (Name its shape with `type`: TypeScript does not take an `interface` for JSON.)
 *
 * A handler that fails with `StepError { retryable: true }` is tried again later. Any other failure,
 * and the last retryable one, is a `StepFailed`. A crash can repeat the step that was under way.
 */
export function step<A, I, E>(
  name: string,
  options: StepOptions & { readonly success: Schema.Codec<A, I> },
  handler: StepHandler<A, E>,
): Effect.Effect<A, StepFailed, WorkflowRun>;
export function step<A extends Schema.Json, E>(
  name: string,
  options: StepOptions,
  handler: StepHandler<A, E>,
): Effect.Effect<A, StepFailed, WorkflowRun>;
export function step<A extends Schema.Json, E>(name: string, handler: StepHandler<A, E>): Effect.Effect<A, StepFailed, WorkflowRun>;
export function step<A, I, E>(
  name: string,
  ...rest: [StepHandler<A, E>] | [StepOptions & { readonly success?: Schema.Codec<A, I> }, StepHandler<A, E>]
): Effect.Effect<A, StepFailed, WorkflowRun> {
  const [options, handler] = rest.length === 1 ? [{}, rest[0]] : rest;
  const saved: SavedAs<A> = options.success ? savedWith(options.success) : savedAsIs();
  return WorkflowRun.use((run) =>
    run.step({
      name,
      kind: "step",
      needs: capabilitiesFor(run.info.arm, options.needs ?? []),
      perform: handler.pipe(
        Effect.catchCause(asStepError),
        Effect.flatMap(saved.encode),
        Effect.map((value) => ({ value })),
      ),
    }),
  ).pipe(Effect.flatMap((value) => saved.decode(value, name)));
}

const VerdictSchema = Schema.Struct({
  /** 0 to 100. */
  score: Schema.Number,
  /** How many hard blockers the work fails. */
  blockers: Schema.Int,
  /** What to change, ready to hand to the next draft. */
  note: Schema.String,
  /** The score reaches the run's pass mark and nothing blocks. */
  passed: Schema.Boolean,
});
export type Verdict = typeof VerdictSchema.Type;

const GivenVerdict = Schema.Struct({
  score: Schema.Number.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 100 }))),
  blockers: Schema.optionalKey(Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)))).annotate({ description: "How many hard blockers the work fails" }),
  problems: Schema.optionalKey(Schema.Array(Schema.String)).annotate({ description: "What to change" }),
});
/** What a judge answers with. */
export type GivenVerdict = typeof GivenVerdict.Type;

const isGivenVerdict = Schema.is(GivenVerdict);
const decodeGivenVerdict = Schema.decodeOption(Schema.fromJsonString(GivenVerdict));

const readVerdict = (answer: string | GivenVerdict): Option.Option<GivenVerdict> =>
  typeof answer === "string"
    ? // A model often wraps the JSON in a sentence or a code fence.
      decodeGivenVerdict(answer.slice(answer.indexOf("{"), answer.lastIndexOf("}") + 1))
    : Option.liftPredicate(answer, isGivenVerdict);

const verdicts = savedWith(VerdictSchema);

/** Who judges: an agent, or a handler that answers with a verdict, or with text holding one as JSON. */
export type JudgeOptions<E> = StepOptions &
  ((AgentQuestion & { readonly handler?: undefined }) | { readonly handler: StepHandler<string | GivenVerdict, E>; readonly prompt?: undefined });

/**
 * A step that judges the work so far. An agent is told how to give its verdict, so the prompt only says
 * what to look at. The score and the blockers are recorded on the run. An answer without a verdict is
 * tried again.
 */
export const judge = <E = never>(name: string, options: JudgeOptions<E>): Effect.Effect<Verdict, StepFailed, WorkflowRun> => {
  const given: StepHandler<string | GivenVerdict, E | StepError> =
    options.handler ?? Effect.map(askAgent({ ...options, returns: GivenVerdict }), ({ value }) => value);
  return WorkflowRun.use((run) =>
    run.step({
      name,
      kind: "eval",
      needs: capabilitiesFor(run.info.arm, options.needs ?? [], options.handler ? undefined : options),
      perform: given.pipe(
        Effect.catchCause(asStepError),
        Effect.flatMap((answer) =>
          Option.match(readVerdict(answer), {
            onNone: () =>
              new StepError({
                signature: "no_verdict",
                message: `"${name}" must answer with JSON holding a score from 0 to 100`,
                retryable: true,
              }),
            onSome: ({ score, blockers = 0, problems = [] }) =>
              Effect.succeed({
                value: { score, blockers, note: problems.join("\n"), passed: score >= run.info.passMark && blockers === 0 },
                score,
                blockers,
              }),
          }),
        ),
      ),
    }),
  ).pipe(Effect.flatMap((value) => verdicts.decode(value, name)));
};

// Handlers that are ready to use.

/** Run a program in the run's folder, without a shell, and answer with what it printed. */
export const command = (
  program: CommandRun["command"],
  options: Omit<CommandRun, "command"> = {},
): Effect.Effect<string, StepError, StepContext> => StepContext.use(({ tools }) => tools.runCommand({ ...options, command: program }));

/** Publish a file from the run's folder, so later steps, reviewers and other machines can reach it. */
export const publishFile = (path: string): Effect.Effect<Artifact, StepError, StepContext> =>
  StepContext.use(({ tools }) => tools.publishFile(path));
