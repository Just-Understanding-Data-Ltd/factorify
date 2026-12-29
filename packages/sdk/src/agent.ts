/** Agents: who answers a question, what is asked, and how the answer comes back as a typed value. */
import { Effect, Predicate, Result, Schema, SchemaIssue, SchemaTransformation } from "effect";
import { isRateLimitSignature } from "@factorify/media-core";
import { askedToFit, jsonIn } from "@factorify/provider-core";
import { acceptedBy, jsonSchemaOf } from "./accepted-value";
import { type AgentReply, type StandingConversation, StepError, type StepTools } from "./journal";
import { makeStep, type StepOptions } from "./make-step";
import { type AgentChoice, type AgentThread, AgentThreadSchema, answerIn, AT_RESERVE, type Feedback, SavedAnswerSchema } from "./protocol";
import { StepContext } from "./runtime";
import { agentCapability, choiceOf, choose, type Chosen, type NamedAgent, settled, type Whom, type WrittenSettings } from "./settings";
import { lendTools, type Tool } from "./tool";

/** An agent with a name, which any step can ask and an arm can set differently. */
export interface Agent<Name extends string = string> extends NamedAgent<Name> {
  /** Functions it may call, whatever an arm sets. */
  readonly tools?: ReadonlyArray<Tool>;
}
export const Agent = <const Name extends string>(
  name: Name,
  { tools, ...settings }: WrittenSettings & { readonly tools?: ReadonlyArray<Tool> } = {},
): Agent<Name> => ({ ...settled(settings), ...(tools ? { tools } : {}), name });

/** A schema for an agent's answer. */
export type AnswerSchema = Schema.Top & { readonly DecodingServices: never; readonly EncodingServices: never };

/** What an answer is: what its schema says, or text when there is no schema (`never`). */
export type Answered<S extends AnswerSchema> = [S] extends [never] ? string : S["Type"];

// A type and not an interface, which TypeScript does not take for JSON.
export type AgentAnswer<A> = {
  readonly value: A;
  /** The conversation up to this answer. Give it to a later question to carry on from here. */
  readonly thread: AgentThread;
};

/** The same for everybody, or by who answers: a fallback may take no tools, and then has to be told something else. */
type ForWhom<A> = A | ((who: AgentChoice) => A);

/** Whom a question goes to, and what they may use for it. */
export type AgentToAsk = Whom<Agent> & {
  readonly timeoutSec?: number | undefined;
  /** Functions the agent may call for this question, besides its own. A `thread` carried on has only these. */
  readonly tools?: ForWhom<ReadonlyArray<Tool>> | undefined;
  /** For an agent that keeps one conversation for good, as a supervisor does. Not together with `thread`. */
  readonly standing?: StandingConversation | undefined;
};

export type AgentQuestion = AgentToAsk & { readonly prompt: ForWhom<string> };

export type AgentOptions<S extends AnswerSchema> = AgentQuestion & {
  /** The shape of the answer. The agent is told it, and what comes back is checked against it. */
  readonly returns?: S;
};

/** The capabilities a step asks its worker for. An arm that cannot be read is reported by the question itself. */
export const capabilitiesFor = (arm: Schema.JsonObject, needs: ReadonlyArray<string | Agent>, whom?: Whom): ReadonlyArray<string> => {
  const capabilityOf = (asked: Whom) => Result.match(choose(arm, asked), { onFailure: () => [], onSuccess: ({ choice }) => [agentCapability(choice.instanceId)] });
  return [...new Set([...(whom ? capabilityOf(whom) : []), ...needs.flatMap((need) => (typeof need === "string" ? [need] : capabilityOf({ agent: need })))])];
};

// What comes back.

const parseJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Json));

const isThread = Schema.is(AgentThreadSchema);
/** Checks the value itself, because TypeScript cannot tell from `returns` which of its two types an answer has. */
const isAnswered = <S extends AnswerSchema, V>(returns: S | undefined, answer: V): answer is V & AgentAnswer<Answered<S>> =>
  Predicate.hasProperty(answer, "value") &&
  Predicate.hasProperty(answer, "thread") &&
  isThread(answer.thread) &&
  (returns === undefined ? typeof answer.value === "string" : Schema.is(returns)(answer.value));

/** An answer as the journal keeps it, with its value as `returns` writes it, and as the code that asked is given it. */
const answerWith = <S extends AnswerSchema>(returns: S | undefined) => {
  const codec = Schema.toCodecJson(returns ?? Schema.String);
  return SavedAnswerSchema.pipe(
    Schema.decodeTo(
      Schema.declare((answer) => isAnswered(returns, answer)),
      SchemaTransformation.transformEffect<AgentAnswer<Answered<S>>, typeof SavedAnswerSchema.Type>({
        decode: ({ value, thread }) =>
          Effect.flatMap(Effect.mapError(Schema.decodeEffect(codec)(value), ({ issue }) => issue), (value) => {
            const answer = { value, thread };
            return isAnswered(returns, answer) ? Effect.succeed(answer) : Effect.fail(new SchemaIssue.InvalidValue({ message: "It is of another type" }));
          }),
        encode: ({ value, thread }) => Effect.mapBoth(Schema.encodeUnknownEffect(codec)(value), { onFailure: ({ issue }) => issue, onSuccess: (value) => ({ value, thread }) }),
      }),
    ),
  );
};

/** The answer as its schema describes it. Fails with why it does not fit. */
const read = <S extends AnswerSchema>(returns: S | undefined, answer: typeof SavedAnswerSchema.Type): Effect.Effect<AgentAnswer<Answered<S>>, string> =>
  Effect.mapError(Schema.decodeEffect(answerWith<S>(returns))(answer), ({ message }) => message);

/** The JSON in what an agent said that fits. */
const readIn = <S extends AnswerSchema>(returns: S, { text, thread }: AgentReply) => {
  const fitting = (json: string) => Effect.flatMap(Effect.mapError(parseJson(json), ({ message }) => message), (value) => read<S>(returns, { value, thread }));
  const [first, ...others] = jsonIn(text);
  // The first once more at the end, because the last one tried says what is wrong.
  return Effect.firstSuccessOf([first, ...others, first].map(fitting));
};

const asText = (value: Schema.Json): string => (typeof value === "string" ? value : JSON.stringify(value));

/** What the reviewer said when the run was sent back, for the end of a prompt. */
const sentBackWith = ({ note, tags = [], data = {}, attachments = [] }: Feedback): ReadonlyArray<string> => [
  note === "" ? "It was sent back." : `It was sent back with this note:\n${note}`,
  ...(tags.length > 0 ? [`The reviewer marked it: ${tags.join(", ")}`] : []),
  ...(Object.keys(data).length > 0 ? [`The reviewer's own fields:\n${JSON.stringify(data)}`] : []),
  // By the address the control plane serves each at: a step that can fetch them reads `feedback.attachments` itself.
  ...(attachments.length > 0 ? [`The reviewer attached, to show what is meant:\n${attachments.map(({ name, mimeType, url }) => `- ${name} (${mimeType}), at ${url}`).join("\n")}`] : []),
];

const CUT_OFF = "An earlier try at this did not finish. Files it made and things it did may remain: check before you do them again.";

/** Whether an agent could not even begin, because its subscription is used up or its login has ended. Somebody else can answer then. */
const couldNotBegin = ({ signature }: StepError): boolean => isRateLimitSignature(signature) || signature === "agent_signed_out";
/** Whether this worker cannot ask it at all. */
const isElsewhere = ({ needs = [] }: StepError): boolean => needs.length > 0;

/**
 * Ask whoever was meant to answer, and each fallback after it for as long as the one before could not begin. When
 * a provider is down to its reserve and a fallback has room above its own, that fallback is asked first. When nobody
 * could answer, the step fails as the one it was meant for did, so that it waits for its room. One that is to stop at
 * its reserve is not asked at all.
 */
const askInTurn = <A, R>(
  { choice, fallbacks = [], standsInFor: before }: Chosen,
  { isAtReserve, stopsAtReserve }: Pick<StepTools, "isAtReserve" | "stopsAtReserve">,
  ask: (who: AgentChoice, more: Pick<AgentThread, "fallbacks" | "standsInFor">, isTakingOver: boolean) => Effect.Effect<A, StepError, R>,
): Effect.Effect<A, StepError, R> =>
  Effect.gen(function* () {
    const { agent, ...meant } = choice;
    const all = [meant, ...fallbacks];
    const reserved = isAtReserve && fallbacks.length > 0 ? yield* Effect.forEach(all, isAtReserve) : all.map(() => false);
    const stopped = stopsAtReserve ? yield* Effect.forEach(all, stopsAtReserve) : all.map(() => false);
    const open = all.map((who, place) => ({ who, place })).filter(({ place }) => !stopped[place]);
    const ready = open.filter(({ place }) => !reserved[place]);
    const order = ready.length > 0 ? [...ready, ...open.filter(({ place }) => reserved[place])] : open;
    const kept = `${AT_RESERVE}${meant.instanceId}`;
    let first: StepError | undefined;
    let meantFailure: StepError | undefined;
    for (const [step, { who, place }] of order.entries()) {
      const isFallback = place > 0;
      const left = order.slice(step + 1).flatMap((next) => (next.place > 0 ? [next.who] : []));
      const because = meantFailure?.signature ?? (reserved[0] ? kept : first?.signature);
      const standsInFor = before ?? (isFallback && because !== undefined ? { ...meant, because } : undefined);
      const asked = yield* Effect.result(
        ask(choiceOf({ ...who, agent }), { ...(left.length > 0 ? { fallbacks: left } : {}), ...(standsInFor ? { standsInFor } : {}) }, first !== undefined),
      );
      if (Result.isSuccess(asked)) return asked.success;
      const { failure } = asked;
      if (!couldNotBegin(failure) && !(isFallback && isElsewhere(failure))) return yield* failure;
      first ??= failure;
      if (!isFallback) meantFailure ??= failure;
    }
    if (stopped[0]) {
      const message = `Only the reserve of "${meant.instanceId}" is left, and its stop_at_reserve in config.toml keeps that`;
      return yield* new StepError({ signature: kept, message, retryable: true });
    }
    return yield* meantFailure ?? first ?? Effect.die("Nobody was asked");
  });

/**
 * What is said to a question by whoever answers it: the agent it was meant for, or a fallback. `fits` is the shape
 * that the answer is to have, which the agent is told and held to. Whoever asked checks the answer.
 */
export const replyTo = (options: AgentQuestion, fits?: Schema.Top): Effect.Effect<AgentReply, StepError, StepContext> =>
  StepContext.use(({ arm, feedback, startedBefore, tools }) =>
    Effect.gen(function* () {
      const { prompt, thread, standing, timeoutSec } = options;
      const chosen = yield* Effect.fromResult(Result.mapError(choose(arm, options), (message) => new StepError({ signature: "arm_malformed", message })));
      const { instructions } = chosen;
      const accepted = fits && acceptedBy(fits);
      const previous = feedback?.previous == null ? undefined : answerIn(feedback.previous);
      return yield* askInTurn(standing ? { ...chosen, fallbacks: [] } : chosen, tools, (who, more, isTakingOver) =>
        Effect.gen(function* () {
          const ownTools = typeof options.tools === "function" ? options.tools(who) : (options.tools ?? []);
          const lent = yield* lendTools([...(options.agent?.tools ?? []), ...ownTools]);
          const { text, thread: answered } = yield* tools.askAgent({
            ...who,
            ...(more.standsInFor ? { standsInFor: more.standsInFor } : {}),
            prompt: [
              ...(instructions ? [instructions] : []),
              typeof prompt === "function" ? prompt(who) : prompt,
              ...(previous ? [`Your previous version:\n${asText(previous)}`] : []),
              ...(feedback ? sentBackWith(feedback) : []),
              // The one before may have come some way until its room was used up.
              ...(startedBefore || isTakingOver ? [CUT_OFF] : []),
              ...(fits ? [askedToFit(fits)] : []),
            ].join("\n\n"),
            ...(startedBefore || isTakingOver ? { cutOff: CUT_OFF } : {}),
            ...(thread ? { thread } : {}),
            ...(standing ? { standing } : {}),
            ...(timeoutSec === undefined ? {} : { timeoutSec }),
            ...(lent.length > 0 ? { tools: lent } : {}),
            ...(accepted ? { answerSchema: jsonSchemaOf(accepted) } : {}),
          });
          return { text, thread: { ...answered, ...more } };
        }),
      );
    }),
  );

/**
 * Ask an agent from inside a step that also does other work. A step that only asks an agent is `agent`.
 * List the agent in the step's `needs`, so that it goes to a worker that has it.
 */
export const askAgent = <S extends AnswerSchema = never>(options: AgentOptions<S>): Effect.Effect<AgentAnswer<Answered<S>>, StepError, StepContext> => {
  const { returns } = options;
  return Effect.flatMap(replyTo(options, returns), (reply) =>
    Effect.mapError(
      returns ? readIn(returns, reply) : read<S>(returns, { value: reply.text, thread: reply.thread }),
      (why) => new StepError({ signature: "answer_does_not_fit", message: `The agent's answer does not fit its schema: ${why}`, retryable: true }),
    ),
  );
};

/**
 * A step that asks an agent. It answers with `value`, which is text unless `returns` gives its shape, and
 * with the `thread` that a later step can carry on. An answer that does not fit its shape is tried again.
 *
 * When the run was sent back to this step, the note and the previous version follow the prompt.
 */
export const agent = <S extends AnswerSchema = never>(name: string, options: AgentOptions<S> & StepOptions) =>
  makeStep(name, { success: answerWith<S>(options.returns), needs: options.needs, timeout: options.timeout, asks: options }, askAgent<S>(options));
