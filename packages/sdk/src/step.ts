/** Steps: the work a workflow does, each done once and remembered under its name. */
import { type GeneratedMedia, type MediaAsk, type MediaKind, mediaRequest, type NoOptions } from "@tx-agent-kit/media-core";
import { Cause, Effect, Option, Schema, type Scope } from "effect";
import { describeFailure, type StepFailed } from "./failure";
import { type AgentAsk, type CommandRun, StepError } from "./journal";
import type { Artifact } from "./protocol";
import { StepContext, WorkflowRun } from "./runtime";
import { type SavedAs, savedAsIs, savedWith } from "./values";

/** What does a step's work. It may use `StepContext`, and resources that are released when the step ends. */
export type StepHandler<A, E> = Effect.Effect<A, E, StepContext | Scope.Scope>;

export interface StepOptions {
  /** Capabilities the worker must have, such as "gpu". */
  readonly needs?: ReadonlyArray<string> | undefined;
}

const isRetryable = Schema.is(Schema.Struct({ retryable: Schema.Literal(true) }));
const isNeedy = Schema.is(Schema.Struct({ needs: Schema.Array(Schema.String) }));

/** Any failure of a handler, as the one kind the engine knows. A bare interrupt stays one. */
const asStepError = <E>(cause: Cause.Cause<E>): Effect.Effect<never, StepError> => {
  if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
  const retryable = cause.reasons.some((reason) => Cause.isFailReason(reason) && isRetryable(reason.error));
  const needs = cause.reasons.flatMap((reason) => (Cause.isFailReason(reason) && isNeedy(reason.error) ? reason.error.needs : []));
  return new StepError({ ...describeFailure(cause), retryable, ...(needs.length > 0 ? { needs } : {}) });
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
      needs: options.needs ?? [],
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
  blockers: Schema.optional(Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)))),
  problems: Schema.optional(Schema.Array(Schema.String)),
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

/**
 * A step that judges the work so far. Its handler answers with a verdict, or with text holding one as
 * JSON: {"score": 0 to 100, "blockers": 0, "problems": ["what to change"]}. The score and the blockers
 * are recorded on the run. Text without a verdict is tried again.
 */
export function judge<E>(name: string, handler: StepHandler<string | GivenVerdict, E>): Effect.Effect<Verdict, StepFailed, WorkflowRun>;
export function judge<E>(name: string, options: StepOptions, handler: StepHandler<string | GivenVerdict, E>): Effect.Effect<Verdict, StepFailed, WorkflowRun>;
export function judge<E>(
  name: string,
  ...rest: [StepHandler<string | GivenVerdict, E>] | [StepOptions, StepHandler<string | GivenVerdict, E>]
): Effect.Effect<Verdict, StepFailed, WorkflowRun> {
  const [options, handler]: [StepOptions, StepHandler<string | GivenVerdict, E>] = rest.length === 1 ? [{}, rest[0]] : rest;
  return WorkflowRun.use((run) =>
    run.step({
      name,
      kind: "eval",
      needs: options.needs ?? [],
      perform: handler.pipe(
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
}

// Handlers that are ready to use.

/**
 * Ask an agent, and answer with its text. When the run was sent back to this step, the note and the
 * previous version follow the prompt.
 */
export const agent = (ask: AgentAsk): Effect.Effect<string, StepError, StepContext> =>
  StepContext.use(({ feedback, tools }) => {
    if (!feedback) return tools.askAgent(ask);
    const previous = typeof feedback.previous === "string" ? feedback.previous : JSON.stringify(feedback.previous);
    return tools.askAgent({
      ...ask,
      prompt: [ask.prompt, ...(previous ? [`Your previous version:\n${previous}`] : []), `It was sent back with this note:\n${feedback.note}`].join("\n\n"),
    });
  });

/** Run a program in the run's folder, without a shell, and answer with what it printed. */
export const command = (
  program: CommandRun["command"],
  options: Omit<CommandRun, "command"> = {},
): Effect.Effect<string, StepError, StepContext> => StepContext.use(({ tools }) => tools.runCommand({ ...options, command: program }));

/**
 * Have a model make an image, a video or sound, publish it, and answer with the file.
 *
 *     const intro = yield* step("intro", generate({ kind: "audio", model: elevenV4, prompt: text, options: { voiceId } }));
 *     const outro = yield* step("outro", generate({ kind: "audio", model: elevenV4, prompt: end, continueFrom: [intro], options: { voiceId } }));
 *
 * What the model does not take is refused before anything is spent. A step repeated after a crash
 * collects the job it paid for. A note from a reviewer starts a new job, but is not added to the prompt:
 * a voice would read it out. Use `StepContext`'s feedback for that.
 */
export const generate = <const K extends MediaKind, O = NoOptions>(ask: MediaAsk<K, O>): Effect.Effect<GeneratedMedia, StepError, StepContext> =>
  StepContext.use(({ tools }) =>
    Effect.gen(function* () {
      const request = yield* Effect.mapError(mediaRequest(ask), ({ signature, message }) => new StepError({ signature, message }));
      const { path, ...made } = yield* tools.generateMedia(request, { timeoutSec: ask.timeoutSec });
      const { uri, sha256, mimeType, bytes } = yield* tools.publishFile(path);
      return { uri, sha256, mimeType, bytes, ...made };
    }),
  );

/** Publish a file from the run's folder, so later steps, reviewers and other machines can reach it. */
export const publishFile = (path: string): Effect.Effect<Artifact, StepError, StepContext> =>
  StepContext.use(({ tools }) => tools.publishFile(path));
