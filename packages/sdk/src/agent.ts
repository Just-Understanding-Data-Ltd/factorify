/** Agents: who answers a question, what is asked, and how the answer comes back as a typed value. */
import { Effect, Predicate, Result, Schema, SchemaIssue, SchemaTransformation } from "effect";
import { type AgentReply, type StandingConversation, StepError } from "./journal";
import { makeStep, type StepOptions } from "./make-step";
import { type AgentThread, AgentThreadSchema, answerIn, type Feedback, SavedAnswerSchema } from "./protocol";
import { StepContext } from "./runtime";
import { agentCapability, choose, type NamedAgent, settled, type Whom, type WrittenSettings } from "./settings";
import { lendTools, type Tool } from "./tool";
import { jsonIn } from "./values";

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

export type AgentQuestion = Whom<Agent> & {
  readonly prompt: string;
  readonly timeoutSec?: number | undefined;
  /** Functions the agent may call for this question, besides its own. A `thread` carried on has only these. */
  readonly tools?: ReadonlyArray<Tool> | undefined;
  /** For an agent that keeps one conversation for good, as a supervisor does. Not together with `thread`. */
  readonly standing?: StandingConversation | undefined;
};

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
const sentBackWith = ({ note, tags = [], data = {} }: Feedback): ReadonlyArray<string> => [
  note === "" ? "It was sent back." : `It was sent back with this note:\n${note}`,
  ...(tags.length > 0 ? [`The reviewer marked it: ${tags.join(", ")}`] : []),
  ...(Object.keys(data).length > 0 ? [`The reviewer's own fields:\n${JSON.stringify(data)}`] : []),
];

const CUT_OFF = "An earlier try at this did not finish. Files it made and things it did may remain: check before you do them again.";

/**
 * Ask an agent from inside a step that also does other work. A step that only asks an agent is `agent`.
 * List the agent in the step's `needs`, so that it goes to a worker that has it.
 */
export const askAgent = <S extends AnswerSchema = never>(options: AgentOptions<S>): Effect.Effect<AgentAnswer<Answered<S>>, StepError, StepContext> =>
  StepContext.use(({ arm, feedback, startedBefore, tools }) =>
    Effect.gen(function* () {
      const { returns, prompt, thread, standing, timeoutSec } = options;
      const { choice, instructions } = yield* Effect.fromResult(Result.mapError(choose(arm, options), (message) => new StepError({ signature: "arm_malformed", message })));
      const lent = yield* lendTools([...(options.agent?.tools ?? []), ...(options.tools ?? [])]);
      const previous = feedback?.previous == null ? undefined : answerIn(feedback.previous);
      const reply = yield* tools.askAgent({
        ...choice,
        prompt: [
          ...(instructions ? [instructions] : []),
          prompt,
          ...(previous ? [`Your previous version:\n${asText(previous)}`] : []),
          ...(feedback ? sentBackWith(feedback) : []),
          ...(startedBefore ? [CUT_OFF] : []),
          ...(returns ? [`Answer only with JSON that fits this JSON Schema:\n${JSON.stringify(Schema.toJsonSchemaDocument(returns))}`] : []),
        ].join("\n\n"),
        ...(startedBefore ? { cutOff: CUT_OFF } : {}),
        ...(thread ? { thread } : {}),
        ...(standing ? { standing } : {}),
        ...(timeoutSec === undefined ? {} : { timeoutSec }),
        ...(lent.length > 0 ? { tools: lent } : {}),
      });
      return yield* Effect.mapError(
        returns ? readIn(returns, reply) : read<S>(returns, { value: reply.text, thread: reply.thread }),
        (why) => new StepError({ signature: "answer_does_not_fit", message: `The agent's answer does not fit its schema: ${why}`, retryable: true }),
      );
    }),
  );

/**
 * A step that asks an agent. It answers with `value`, which is text unless `returns` gives its shape, and
 * with the `thread` that a later step can carry on. An answer that does not fit its shape is tried again.
 *
 * When the run was sent back to this step, the note and the previous version follow the prompt.
 */
export const agent = <S extends AnswerSchema = never>(name: string, options: AgentOptions<S> & StepOptions) =>
  makeStep(name, { success: answerWith<S>(options.returns), needs: options.needs, timeout: options.timeout, asks: options }, askAgent<S>(options));
