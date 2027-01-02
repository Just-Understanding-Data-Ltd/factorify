/** Steps: the work a workflow does, each done once and remembered under its name. */
import { type GeneratedMedia, GeneratedMediaSchema, type MediaAsk, mediaCapability, type MediaKind, mediaRequest, type NoOptions, providerOf } from "@factorify/media-core";
import { jsonIn } from "@factorify/provider-core";
import { Effect, Option, Schema, type Scope } from "effect";
import { LanguageModel } from "effect/ai";
import type { Activity } from "effect/workflow";
import type { AgentQuestion } from "./agent";
import { throughAgent } from "./agent-model";
import { STANDS_FOR } from "./annotations";
import type { StepFailed } from "./failure";
import { type CommandRun, type FolderToStore, type PrunedFiles, StepError } from "./journal";
import { asStepError, makeStep, type StepOptions } from "./make-step";
import { type Artifact, CriterionResultSchema, passes, type PublishedRef, type StepPart, type StoredFolder } from "./protocol";
import { type Checked, type Criterion, criteriaPrompt, GivenCriteria, listed, misfitOf, readCriteria, verdictOf } from "./rubric";
import { RunContext, type RunInfo, StepContext } from "./runtime";
import type { WorkflowServices } from "./workflow";

/** What does a step's work. It may use `StepContext`, and resources that are released when the step ends. */
export type StepHandler<A, E> = Effect.Effect<A, E, StepContext | Scope.Scope>;

/** A step is an Activity of `effect/workflow` whose failures are all a `StepFailed`. */
type Step<Success extends Schema.Constraint, R = never> = Activity.Activity<Success, typeof StepFailed, R>;

/**
 * Do something once. A finished step answers with what it produced instead of running again, however
 * often the workflow is called. It answers with text, as an agent and a command do. For anything else
 * give a `success` schema: what a replay reads back from the journal is checked against it.
 *
 * A handler that fails with `StepError { retryable: true }` is tried again later. Any other failure,
 * and the last retryable one, is a `StepFailed`. A crash can repeat the step that was under way.
 *
 * It is an Activity, so `step(...).pipe(Activity.retry({ times: 3 }))` says how often it is tried instead.
 */
export function step<E>(name: string, handler: StepHandler<string, E>): Step<typeof Schema.String>;
export function step<E>(name: string, options: StepOptions & { readonly success?: undefined }, handler: StepHandler<string, E>): Step<typeof Schema.String>;
export function step<A, I, E>(name: string, options: StepOptions & { readonly success: Schema.Codec<A, I> }, handler: StepHandler<A, E>): Step<Schema.Codec<A, I>>;
export function step<A, I, E>(
  name: string,
  ...rest: [StepHandler<string, E>] | [StepOptions & { readonly success?: Schema.Codec<A, I> | undefined }, StepHandler<A | string, E>]
): Effect.Effect<A | string, StepFailed, WorkflowServices> {
  const [options, handler] = rest.length === 1 ? [{}, rest[0]] : rest;
  return makeStep(name, { ...options, success: options.success ?? Schema.String }, handler);
}

const VerdictSchema = Schema.Struct({
  /** 0 to 100. */
  score: Schema.Finite,
  /** How many hard blockers the work fails. */
  blockers: Schema.Int,
  /** What to change, ready to hand to the next draft. */
  note: Schema.String,
  /** The score reaches the run's pass mark and nothing blocks. */
  passed: Schema.Boolean,
  /** How each criterion did, when the work was judged by criterion. */
  criteria: Schema.optionalKey(Schema.Array(CriterionResultSchema)),
});
/** What a judge says of the work. An Activity whose success it is counts as a judge: its score and its blockers are recorded on the run. */
export const Verdict = VerdictSchema.annotate({ [STANDS_FOR]: "verdict" });
export type Verdict = typeof VerdictSchema.Type;

const GivenVerdict = Schema.Struct({
  score: Schema.Finite.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 100 }))),
  blockers: Schema.optionalKey(Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)))).annotate({ description: "How many hard blockers the work fails" }),
  problems: Schema.optionalKey(Schema.Array(Schema.String)).annotate({ description: "What to change" }),
});
/** What a judge answers with. */
export type GivenVerdict = typeof GivenVerdict.Type;

const noVerdict = (message: string) => new StepError({ signature: "no_verdict", message, retryable: true });

/** Reads a judge's answer, which may be text with the JSON somewhere in it. */
const readAs = <A, I>(schema: Schema.Codec<A, I>, wanted: string) => {
  const decode = Schema.decodeOption(Schema.fromJsonString(schema));
  const fits = Schema.is(schema);
  return (name: string, answer: string | A): Effect.Effect<A, StepError> =>
    Option.match(
      typeof answer === "string"
        ? Option.firstSomeOf(jsonIn(answer).map((json) => decode(json)))
        : Option.liftPredicate(answer, fits),
      { onNone: () => noVerdict(`"${name}" must answer with JSON holding ${wanted}`), onSome: Effect.succeed },
    );
};
const readVerdict = readAs(GivenVerdict, "a score from 0 to 100");
const readResults = readAs(GivenCriteria, "`criteria`: the id, score, passed and evidence of each");

/** An agent, or a handler that answers with `Given`, or with text holding it as JSON. */
type JudgedBy<Given, E> = (AgentQuestion & { readonly handler?: undefined }) | { readonly handler: StepHandler<string | Given, E>; readonly prompt?: undefined };

/** Code that is held to the criteria by type: it says of each, under its id, whether the work passes. */
interface JudgedInCode<Id extends string, E> {
  /** The `criteria` that the factory's rubric is given too. Their weights and blockers count as the run's rubric has them. */
  readonly by: object & { readonly [Each in Id]: Criterion };
  readonly handler: StepHandler<{ readonly [Each in Id]: Checked }, E>;
}

/** Who judges, and how: with one score for the whole work, or `by: "criterion"` with a result for each criterion of the rubric. Code can go `by` the criteria themselves. */
export type JudgeOptions<E, Id extends string = never> = StepOptions &
  ((JudgedBy<GivenVerdict, E> & { readonly by?: undefined }) | (JudgedBy<GivenCriteria, E> & { readonly by: "criterion" }) | JudgedInCode<Id, E>);

/** The work as a whole, by the score the judge gives it. */
const overall = <E>(name: string, options: JudgedBy<GivenVerdict, E>, { passMark }: RunInfo) => {
  const given: StepHandler<string | GivenVerdict, E | StepError> =
    options.handler ??
    Effect.map(
      throughAgent(options)((who) =>
        LanguageModel.generateObject({
          prompt: typeof options.prompt === "function" ? options.prompt(who) : options.prompt,
          schema: GivenVerdict,
        }),
      ),
      ({ value }) => value,
    );
  return given.pipe(
    Effect.catchCause(asStepError),
    Effect.flatMap((answer) => readVerdict(name, answer)),
    Effect.map(({ score, blockers = 0, problems = [] }) => ({ score, blockers, note: problems.join("\n"), passed: passes({ score, blockers }, passMark) })),
  );
};

/** Each criterion by itself. The rubric is read first: when it cannot be, nothing is asked or paid for. */
const byCriterion = <E>(name: string, options: JudgedBy<GivenCriteria, E>, { rubric, passMark }: RunInfo) =>
  Effect.gen(function* () {
    const criteria = yield* readCriteria(rubric);
    const suffix = `\n\n${criteriaPrompt(criteria)}`;
    const given: StepHandler<string | GivenCriteria, E | StepError> =
      options.handler ??
      Effect.map(
        throughAgent(options)((who) =>
          LanguageModel.generateObject({
            prompt: `${typeof options.prompt === "function" ? options.prompt(who) : options.prompt}${suffix}`,
            schema: GivenCriteria,
          }),
        ),
        ({ value }) => value,
      );
    const { criteria: results } = yield* Effect.flatMap(Effect.catchCause(given, asStepError), (answer) => readResults(name, answer));
    const misfit = misfitOf(criteria, results);
    return misfit === undefined ? verdictOf(criteria, results, passMark) : yield* noVerdict(`"${name}" must judge each criterion of the rubric once, but ${misfit}`);
  });

const judging = <E>(name: string, options: JudgeOptions<E, string>, info: RunInfo) => {
  if (options.by === undefined) return overall(name, options, info);
  return byCriterion(name, options.by === "criterion" ? options : { handler: Effect.map(options.handler, listed) }, info);
};

/**
 * A step that judges the work so far. An agent is told how to give its verdict, so the prompt only says
 * what to look at. The score and the blockers are recorded on the run. An answer without a verdict is
 * tried again.
 *
 * With `by: "criterion"` the judge gives a result for each criterion of the factory's rubric, and the
 * score and the blockers are calculated from those, with the criteria's weights. Code that checks them is
 * given the criteria themselves, so that leaving one out is an error:
 *
 *     yield* judge("checks", { by: criteria, handler: Effect.succeed({ length: { passed: words <= 300 }, links: { passed: true } }) });
 */
export const judge = <E = never, const Id extends string = never>(name: string, options: JudgeOptions<E, Id>): Step<typeof Verdict, RunContext> =>
  makeStep(name, { success: Verdict, needs: options.needs, timeout: options.timeout, asks: options.handler ? undefined : options }, RunContext.use((run) => judging(name, options, run)));

// Handlers that are ready to use.

/** What `judge` does, for an Activity whose success is `Verdict`: ask for a verdict on the work, by the run's own rubric and pass mark. */
export const askJudge = <E = never, const Id extends string = never>(options: Omit<JudgeOptions<E, Id>, keyof StepOptions> & JudgeOptions<E, Id>): Effect.Effect<Verdict, StepError, StepContext | RunContext | Scope.Scope> =>
  Effect.gen(function* () {
    const { step: name } = yield* StepContext;
    return yield* judging(name, options, yield* RunContext);
  });

/** Run a program in the run's folder, without a shell, and answer with what it printed. */
export const command = (
  program: CommandRun["command"],
  options: Omit<CommandRun, "command"> = {},
): Effect.Effect<string, StepError, StepContext> => StepContext.use(({ tools }) => tools.runCommand({ ...options, command: program }));

/**
 * Have a model make a file from inside a step that also does other work. A step that only does this is
 * `generate`. The step's `success` is then up to you; `GeneratedMediaSchema` is what this answers with.
 */
export const generateMedia = <const K extends MediaKind, O = NoOptions>(ask: MediaAsk<K, O>): Effect.Effect<GeneratedMedia, StepError, StepContext> =>
  StepContext.use(({ tools }) =>
    Effect.gen(function* () {
      const request = yield* Effect.mapError(mediaRequest(ask), ({ signature, message }) => new StepError({ signature, message }));
      const { path, ...made } = yield* tools.generateMedia(request, { timeoutSec: ask.timeoutSec });
      const { uri, sha256, mimeType, bytes } = yield* tools.publishFile(path);
      return { uri, sha256, mimeType, bytes, ...made };
    }),
  );

/**
 * A step that has a model make an image, a video or sound, publishes it, and answers with the file.
 *
 *     const intro = yield* generate("intro", { kind: "audio", model: elevenV4, prompt: text, options: { voiceId } });
 *     const outro = yield* generate("outro", { kind: "audio", model: elevenV4, prompt: end, continueFrom: [intro], options: { voiceId } });
 *
 * What the model does not take is refused before anything is spent. A step repeated after a crash
 * collects the job it paid for. A note from a reviewer starts a new job, but is not added to the prompt:
 * a voice would read it out. Use `generateMedia` and `StepContext`'s feedback for that.
 */
export const generate = <const K extends MediaKind, O = NoOptions>(name: string, ask: MediaAsk<K, O> & StepOptions): Step<typeof GeneratedMediaSchema> => {
  const provider = providerOf(typeof ask.model === "string" ? ask.model : ask.model.name);
  return makeStep(name, { needs: [...(provider ? [mediaCapability(provider)] : []), ...(ask.needs ?? [])], timeout: ask.timeout, success: GeneratedMediaSchema }, generateMedia(ask));
};

/** Publish a file from the run's folder, so later steps, reviewers and other machines can reach it. */
export const publishFile = (path: string): Effect.Effect<Artifact, StepError, StepContext> =>
  StepContext.use(({ tools }) => tools.publishFile(path));

/** Remove intermediate published files of this run from R2, local storage and artifact records, keeping only `keepUris` and attachments. */
export const prunePublishedFiles = (keepUris: ReadonlyArray<string>): Effect.Effect<PrunedFiles, StepError, StepContext> =>
  StepContext.use(({ tools }) =>
    tools.pruneFiles ? tools.pruneFiles(keepUris) : Effect.succeed({ removed: 0, freedBytes: 0 }),
  );

/**
 * Keep a folder of this machine in the bucket, wherever on the machine it is, so that its copy here can go:
 *
 *     yield* storeFolder({ folder: "/renders/2026-10", as: "renders/2026-10", thenRemove: true });
 *
 * Each file is read back from the bucket and compared with the disk. With `thenRemove` the folder goes from
 * the machine once all of them came back the same and nothing in it changed meanwhile. A file that is
 * there already is not sent again, so a step that is tried again goes on where it stopped.
 */
export const storeFolder = (folder: FolderToStore): Effect.Effect<StoredFolder, StepError, StepContext> =>
  StepContext.use(({ tools }) => tools.storeFolder(folder));

/** Link this run to something the step created elsewhere. Saved in the same transaction as the step's outcome. */
export const publishRef = (ref: PublishedRef): Effect.Effect<PublishedRef, StepError, StepContext> =>
  StepContext.use(({ publishRef: record }) => record(ref));

/**
 * Tell of a part of this step's work that took time of its own, such as a render or a check, so that the figures show
 * where the time of a step goes:
 *
 *     yield* recordPart({ kind: "render", ok: true, durationMs, program: "renderer" });
 *
 * It is told together with the step's outcome, also when the step fails, and changes nothing of the run.
 */
export const recordPart = (part: StepPart): Effect.Effect<void, never, StepContext> => StepContext.use(({ recordPart: record }) => record(part));
