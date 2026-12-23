/** Agents: who answers a question, what is asked, and how the answer comes back as a typed value. */
import { Effect, Result, Schema } from "effect";
import { StepFailed } from "./failure";
import { type StandingConversation, StepError } from "./journal";
import { type AgentThread, answerIn, type Feedback, SavedAnswerSchema, VALUE_UNREADABLE } from "./protocol";
import { StepContext, WorkflowRun } from "./runtime";
import { agentCapability, choose, type NamedAgent, settled, type Whom, type WrittenSettings } from "./settings";
import type { StepOptions } from "./step";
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

/** Checks the value itself, because TypeScript cannot tell from `returns` which of its two types an answer has. */
const isAnswered = <S extends AnswerSchema, V>(returns: S | undefined, value: V): value is V & Answered<S> =>
  returns === undefined ? typeof value === "string" : Schema.is(returns)(value);

/** The value as its schema describes it. Fails with why it does not fit. */
const read = <S extends AnswerSchema>(returns: S | undefined, json: Schema.Json): Effect.Effect<Answered<S>, string> =>
  Schema.decodeUnknownEffect(Schema.toCodecJson(returns ?? Schema.String))(json).pipe(
    Effect.mapError(({ message }) => message),
    Effect.flatMap((value) => (isAnswered(returns, value) ? Effect.succeed(value) : Effect.fail("It is of another type"))),
  );

/** The JSON in an answer that fits, as it is and as its schema describes it. */
const readIn = <S extends AnswerSchema>(returns: S, answer: string) => {
  const fitting = (text: string) =>
    Effect.gen(function* () {
      const json = yield* Effect.mapError(parseJson(text), ({ message }) => message);
      return { json, value: yield* read<S>(returns, json) };
    });
  const [first, ...others] = jsonIn(answer);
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

const ask = <S extends AnswerSchema>(options: AgentOptions<S>) =>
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
      const { json, value } = yield* Effect.mapError(
        returns ? readIn(returns, reply.text) : Effect.map(read<S>(returns, reply.text), (value) => ({ json: reply.text, value })),
        (why) => new StepError({ signature: "answer_does_not_fit", message: `The agent's answer does not fit its schema: ${why}`, retryable: true }),
      );
      return { value, json, thread: reply.thread };
    }),
  );

/**
 * Ask an agent from inside a step that also does other work. A step that only asks an agent is `agent`.
 * List the agent in the step's `needs`, so that it goes to a worker that has it.
 */
export const askAgent = <S extends AnswerSchema = never>(
  options: AgentOptions<S>,
): Effect.Effect<AgentAnswer<Answered<S>>, StepError, StepContext> => Effect.map(ask(options), ({ value, thread }) => ({ value, thread }));

/**
 * A step that asks an agent. It answers with `value`, which is text unless `returns` gives its shape, and
 * with the `thread` that a later step can carry on. An answer that does not fit its shape is tried again.
 *
 * When the run was sent back to this step, the note and the previous version follow the prompt.
 */
export const agent = <S extends AnswerSchema = never>(
  name: string,
  options: AgentOptions<S> & StepOptions,
): Effect.Effect<AgentAnswer<Answered<S>>, StepFailed, WorkflowRun> =>
  WorkflowRun.use((run) =>
    run.step({
      name,
      kind: "step",
      needs: capabilitiesFor(run.info.arm, options.needs ?? [], options),
      timeout: options.timeout,
      perform: Effect.map(ask(options), ({ json, thread }) => ({ value: { value: json, thread } })),
    }),
  ).pipe(
    Effect.flatMap((saved) =>
      Schema.decodeUnknownEffect(SavedAnswerSchema)(saved).pipe(
        Effect.mapError(({ message }) => message),
        Effect.flatMap(({ value, thread }) => Effect.map(read<S>(options.returns, value), (read) => ({ value: read, thread }))),
        Effect.mapError((why) => new StepFailed({ step: name, signature: VALUE_UNREADABLE, message: `"${name}" holds an answer that does not fit its schema: ${why}` })),
      ),
    ),
  );
