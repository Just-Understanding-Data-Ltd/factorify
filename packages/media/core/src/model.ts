/** Models as data: what each one takes and costs. A request is checked against it before anything is spent. */
import { Effect, Result, Schema } from "effect";
import type { GeneratedMedia, MediaKind, MediaReference, MediaRequest, ReferenceFile, ReferenceRole } from "./request";
import { providerOf } from "./request";

/** One use a model has for reference files. */
export interface ReferenceRule {
  readonly kind: MediaKind;
  readonly role: ReferenceRole;
  readonly max: number;
  /** How many it cannot do without. */
  readonly min?: number;
  /** Whether each may say how strongly it counts. */
  readonly strength?: boolean;
}

export type Durations = ReadonlyArray<number> | { readonly min: number; readonly max: number; readonly wholeSeconds?: boolean };

/** A request to one model, with that model's settings decoded. */
export type ModelRequest<O> = Omit<MediaRequest, "options"> & { readonly options: O };

/** Settings of a model that has none. */
export const noOptions = Schema.Record(Schema.String, Schema.Never);
export type NoOptions = typeof noOptions.Type;

/** What is left out, the model does not take. */
export interface MediaModelFacts<K extends MediaKind> {
  /** The provider's id in this code base, such as `elevenlabs`. */
  readonly provider: string;
  /** The provider's own id of the model. */
  readonly id: string;
  readonly kind: K;
  readonly prompt?: { readonly required?: boolean; readonly maxChars?: number };
  readonly references?: ReadonlyArray<ReferenceRule>;
  /** The most references of all roles together. */
  readonly maxReferences?: number;
  /** It can carry on from earlier requests, of which it takes this many ids. */
  readonly continues?: { readonly maxIds: number };
  readonly duration?: { readonly seconds: Durations; readonly required?: boolean };
  readonly aspectRatios?: ReadonlyArray<string>;
  /** A whole number from 0 to `max`. */
  readonly seed?: { readonly max: number };
}

export interface MediaModelSpec<K extends MediaKind, O, I> extends MediaModelFacts<K> {
  readonly options: Schema.Codec<O, I>;
  /** Combinations the facts cannot tell, such as two settings that exclude each other: what is wrong, if anything. */
  readonly refuse?: (request: ModelRequest<O>) => string | undefined;
  /** The most the request can cost. It is held against the run's limit before the call. */
  readonly estimateMillicents: (request: ModelRequest<O>) => number;
  /** The provider's models, so that a refusal can name one that does take the request. */
  readonly family: () => ReadonlyArray<AnyMediaModel>;
}

const ABOUT = ["model", "kind", "prompt", "references", "continueFrom", "durationSec", "aspectRatio", "seed", "options"] as const;

export const MediaProblemSchema = Schema.Struct({
  about: Schema.Literals(ABOUT),
  /** What this model does not take. */
  message: Schema.String,
  /** The provider's models that do take it. */
  modelsThatDo: Schema.Array(Schema.String),
});
export type MediaProblem = typeof MediaProblemSchema.Type;
type Problem = Pick<MediaProblem, "about" | "message">;

/** The model cannot do what was asked. Nothing was sent, and nothing spent. */
export class MediaRefused extends Schema.TaggedError<MediaRefused>()("MediaRefused", {
  signature: Schema.tag("media_refused"),
  message: Schema.String,
  model: Schema.String,
  problems: Schema.Array(MediaProblemSchema),
}) {}

/** A model whose settings are not known, as a provider lists it. */
export interface AnyMediaModel extends MediaModelFacts<MediaKind> {
  /** `<provider>/<id>`. */
  readonly name: string;
  readonly problems: (request: MediaRequest) => ReadonlyArray<Problem>;
  /** The most the request can cost, in millicents, if this model takes it. */
  readonly check: (request: MediaRequest) => Effect.Effect<number, MediaRefused>;
}

export interface MediaModel<K extends MediaKind, O> extends AnyMediaModel {
  readonly kind: K;
  readonly encodeOptions: (options: O) => Effect.Effect<Schema.Json, MediaRefused>;
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

const promptProblems = ({ prompt: rule }: MediaModelFacts<MediaKind>, { prompt }: MediaRequest): ReadonlyArray<string> => {
  if (prompt === undefined || prompt.trim() === "") return rule?.required ? ["it needs a prompt"] : [];
  if (rule === undefined) return ["it takes no prompt"];
  return rule.maxChars !== undefined && prompt.length > rule.maxChars
    ? [`its prompt is at most ${rule.maxChars} characters, and this one is ${prompt.length}`]
    : [];
};

const referenceProblems = ({ references: rules = [], maxReferences }: MediaModelFacts<MediaKind>, { references }: MediaRequest): ReadonlyArray<string> => {
  const what = ({ role, kind }: Pick<ReferenceFile, "role" | "kind">) => `${role} ${kind}`;
  const known = new Set(rules.map(what));
  const given = new Set(references.map(what));
  return [
    ...[...given].filter((each) => !known.has(each)).map((each) => `it takes no ${each}`),
    ...rules.flatMap((rule) => {
      const files = references.filter((file) => what(file) === what(rule));
      const { max, min = 0 } = rule;
      return [
        ...(files.length > max ? [`it takes at most ${count(max, what(rule))}, and ${files.length} were given`] : []),
        ...(files.length < min ? [`it needs ${count(min, what(rule))}`] : []),
        ...(files.some(({ strength }) => strength !== undefined) && !rule.strength ? [`it takes no strength for a ${what(rule)}`] : []),
      ];
    }),
    ...(references.some(({ strength = 0 }) => !(strength >= 0 && strength <= 1)) ? ["a strength is from 0 to 1"] : []),
    ...(maxReferences !== undefined && references.length > maxReferences
      ? [`it takes at most ${count(maxReferences, "reference")} in all, and ${references.length} were given`]
      : []),
  ];
};

const continueProblems = ({ continues }: MediaModelFacts<MediaKind>, { continueFrom }: MediaRequest): ReadonlyArray<string> => {
  if (continueFrom.length === 0) return [];
  if (!continues) return ["it does not carry on from earlier requests"];
  return continueFrom.length > continues.maxIds
    ? [`it carries on from at most ${count(continues.maxIds, "earlier request")}, and ${continueFrom.length} were given; give the latest ones`]
    : [];
};

const durationProblems = ({ duration }: MediaModelFacts<MediaKind>, { durationSec }: MediaRequest): ReadonlyArray<string> => {
  if (durationSec === undefined) return duration?.required ? ["it must be told the duration, which decides the price"] : [];
  if (!duration) return ["it takes no duration"];
  const { seconds } = duration;
  if ("min" in seconds) {
    const { min, max, wholeSeconds = false } = seconds;
    return durationSec >= min && durationSec <= max && (!wholeSeconds || Number.isInteger(durationSec))
      ? []
      : [`its duration is ${wholeSeconds ? "a whole number " : ""}from ${min} to ${max} seconds, not ${durationSec}`];
  }
  return seconds.includes(durationSec) ? [] : [`its duration is ${seconds.join(", ")} seconds, not ${durationSec}`];
};

const ratioProblems = ({ aspectRatios }: MediaModelFacts<MediaKind>, { aspectRatio }: MediaRequest): ReadonlyArray<string> => {
  if (aspectRatio === undefined || aspectRatios?.includes(aspectRatio)) return [];
  return [aspectRatios ? `its aspect ratio is ${aspectRatios.join(", ")}, not ${aspectRatio}` : "it takes no aspect ratio"];
};

const seedProblems = ({ seed: rule }: MediaModelFacts<MediaKind>, { seed }: MediaRequest): ReadonlyArray<string> => {
  if (seed === undefined) return [];
  if (!rule) return ["it takes no seed"];
  return Number.isInteger(seed) && seed >= 0 && seed <= rule.max ? [] : [`its seed is a whole number from 0 to ${rule.max}, not ${seed}`];
};

export const refusal = (model: string, problems: ReadonlyArray<MediaProblem>): MediaRefused =>
  new MediaRefused({
    model,
    problems,
    message: `${model} cannot do this: ${problems
      .map(({ about, message, modelsThatDo }) => {
        const [first] = modelsThatDo;
        if (about === "options") return message;
        return `${message} (${first === undefined ? `no model of ${providerOf(model)} would` : `${modelsThatDo.join(", ")} would`})`;
      })
      .join("; ")}`,
  });

/** Declare a model. */
export const defineModel = <const K extends MediaKind, O, I>(spec: MediaModelSpec<K, O, I>): MediaModel<K, O> => {
  const { options, refuse, estimateMillicents, family, ...facts } = spec;
  const name = `${facts.provider}/${facts.id}`;
  const codec = Schema.toCodecJson(options);
  // A setting the model does not have is a mistake, not something to leave out quietly.
  const strict = { onExcessProperty: "error" } as const;
  const decode = Schema.decodeResult(codec, strict);
  const encode = Schema.encodeEffect(codec, strict);
  const typed = (request: MediaRequest): Result.Result<ModelRequest<O>, string> =>
    Result.mapBoth(decode(request.options ?? {}), {
      onFailure: (error) => `its options do not fit: ${error.message}`,
      onSuccess: (decoded) => ({ ...request, options: decoded }),
    });

  const problems = (request: MediaRequest): ReadonlyArray<Problem> => {
    if (request.kind !== facts.kind) return [{ about: "kind", message: `it makes ${facts.kind}, not ${request.kind}` }];
    const about = (what: Problem["about"], messages: ReadonlyArray<string>) => messages.map((message) => ({ about: what, message }));
    const own = typed(request);
    const wrong = Result.isFailure(own) ? own.failure : refuse?.(own.success);
    return [
      ...about("prompt", promptProblems(facts, request)),
      ...about("references", referenceProblems(facts, request)),
      ...about("continueFrom", continueProblems(facts, request)),
      ...about("durationSec", durationProblems(facts, request)),
      ...about("aspectRatio", ratioProblems(facts, request)),
      ...about("seed", seedProblems(facts, request)),
      ...about("options", wrong === undefined ? [] : [wrong]),
    ];
  };

  const refused = (request: MediaRequest, found: ReadonlyArray<Problem>): MediaRefused =>
    refusal(
      name,
      found.map((problem) => ({
        ...problem,
        modelsThatDo:
          problem.about === "options"
            ? []
            : family()
                .filter((other) => other.kind === request.kind && !other.problems(request).some(({ about }) => about === problem.about))
                .map((other) => other.name),
      })),
    );

  return {
    ...facts,
    name,
    problems,
    check: (request) =>
      Effect.suspend(() => {
        const found = problems(request);
        const own = typed(request);
        if (found.length > 0 || Result.isFailure(own)) return refused(request, found);
        const estimate = Math.ceil(estimateMillicents(own.success));
        // It would pass every limit, and the journal would refuse the note of a job that is paid for.
        if (!Number.isFinite(estimate)) return refusal(name, [{ about: "options", message: "it cannot tell what this would cost", modelsThatDo: [] }]);
        return Effect.succeed(estimate);
      }),
    encodeOptions: (given) =>
      Effect.mapError(encode(given), (error) =>
        refusal(name, [{ about: "options", message: `its options do not fit: ${error.message}`, modelsThatDo: [] }]),
      ),
  };
};

/** The model and its settings: a declared one, whose settings the compiler knows, or a name, which takes none. */
type Chosen<K extends MediaKind, O> =
  | ({ readonly model: MediaModel<NoInfer<K>, O> } & (Record<never, never> extends O ? { readonly options?: O } : { readonly options: O }))
  | { readonly model: string; readonly options?: never };

/** What an author asks for. */
export type MediaAsk<K extends MediaKind, O> = {
  readonly kind: K;
  /** What to make; for speech, the words to say. */
  readonly prompt?: string;
  readonly references?: ReadonlyArray<MediaReference>;
  /** Earlier work to carry on from, oldest first: what `generate` answered, or the provider's request ids. */
  readonly continueFrom?: ReadonlyArray<GeneratedMedia | string>;
  readonly durationSec?: number;
  readonly aspectRatio?: string;
  readonly seed?: number;
  /** How long one try waits for the provider. The next try carries on with the same job. An hour by default. */
  readonly timeoutSec?: number;
} & Chosen<K, O>;

const requestIdOf = (model: string, earlier: GeneratedMedia | string): Effect.Effect<string, MediaRefused> => {
  if (typeof earlier === "string") return Effect.succeed(earlier);
  const refuse = (message: string) => refusal(model, [{ about: "continueFrom", message, modelsThatDo: [] }]);
  if (providerOf(earlier.model) !== providerOf(model)) return refuse(`it cannot carry on from work of ${earlier.model}`);
  if (earlier.requestId === undefined) return refuse(`the earlier work of ${earlier.model} has no request id to carry on from`);
  return Effect.succeed(earlier.requestId);
};

/** The request an author's ask stands for, checked already when the model is a declared one. */
export const mediaRequest = <K extends MediaKind, O>(ask: MediaAsk<K, O>): Effect.Effect<MediaRequest, MediaRefused> =>
  Effect.gen(function* () {
    const { kind, model, prompt, references = [], continueFrom = [], durationSec, aspectRatio, seed } = ask;
    const name = typeof model === "string" ? model : model.name;
    if (typeof model === "string" && ask.options !== undefined) {
      return yield* refusal(name, [{ about: "options", message: "a model given by name takes no options; give the model itself", modelsThatDo: [] }]);
    }
    const options = typeof ask.model === "string" || ask.options === undefined ? undefined : yield* ask.model.encodeOptions(ask.options);
    const request: MediaRequest = {
      kind,
      model: name,
      ...(prompt === undefined ? {} : { prompt }),
      references: references.map((reference): ReferenceFile => {
        const { kind: fileKind, role, strength } = reference;
        const file = "artifact" in reference ? { uri: reference.artifact.uri, sha256: reference.artifact.sha256, mimeType: reference.artifact.mimeType } : { uri: reference.uri };
        return { kind: fileKind, role, ...(strength === undefined ? {} : { strength }), ...file };
      }),
      continueFrom: yield* Effect.forEach(continueFrom, (earlier) => requestIdOf(name, earlier)),
      ...(durationSec === undefined ? {} : { durationSec }),
      ...(aspectRatio === undefined ? {} : { aspectRatio }),
      ...(seed === undefined ? {} : { seed }),
      ...(options === undefined ? {} : { options }),
    };
    if (typeof model !== "string") yield* model.check(request);
    return request;
  });
