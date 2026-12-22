/** Agents: who answers a question, what is asked, and how the answer comes back as a typed value. */
import { type ReasoningLevel, ReasoningLevelSchema, TurnSettingsSchema, type TurnSettings } from "@tx-agent-kit/provider-core/model";
import { Effect, Option, Result, Schema } from "effect";
import { StepFailed } from "./failure";
import { StepError } from "./journal";
import { type AgentChoice, type AgentThread, AgentThreadSchema } from "./protocol";
import { StepContext, WorkflowRun } from "./runtime";
import type { StepOptions } from "./step";

/** The instance that answers when nothing names another. */
const DEFAULT_INSTANCE = "claude";

/** How an agent is set: by its definition, and by an arm that changes it. */
export const AgentSettings = Schema.Struct({
  /** A provider set up under Providers, by its id: its own login, address and default model. */
  instanceId: Schema.optionalKey(Schema.NonEmptyString),
  model: Schema.optionalKey(Schema.NonEmptyString),
  /** How much it thinks, on a scale that all providers share. */
  reasoning: Schema.optionalKey(ReasoningLevelSchema),
  /** Settings the model declares, by their ids. */
  options: Schema.optionalKey(TurnSettingsSchema),
  /** Said at the start of every conversation with the agent. */
  instructions: Schema.optionalKey(Schema.String),
});
export type AgentSettings = typeof AgentSettings.Type;

/** An agent with a name, which any step can ask and an arm can set differently. */
export interface Agent<Name extends string = string> extends AgentSettings {
  readonly name: Name;
}
export const Agent = <const Name extends string>(name: Name, settings: AgentSettings = {}): Agent<Name> => ({ ...settings, name });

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

/** Whom to ask: a conversation to carry on, which keeps its agent, or else an agent, an instance or neither. */
type Whom =
  | {
      readonly thread: AgentThread;
      readonly agent?: undefined;
      readonly instanceId?: undefined;
      readonly model?: undefined;
      readonly reasoning?: undefined;
      readonly options?: undefined;
    }
  | {
      readonly thread?: undefined;
      readonly agent?: Agent | undefined;
      readonly instanceId?: string | undefined;
      readonly model?: string | undefined;
      readonly reasoning?: ReasoningLevel | undefined;
      readonly options?: TurnSettings | undefined;
    };

export type AgentQuestion = Whom & { readonly prompt: string; readonly timeoutSec?: number | undefined };

export type AgentOptions<S extends AnswerSchema> = AgentQuestion & {
  /** The shape of the answer. The agent is told it, and what comes back is checked against it. */
  readonly returns?: S;
};

// Who answers.

type Layer = { readonly [K in keyof AgentSettings]?: AgentSettings[K] | undefined };
type Setup = Layer & { readonly instanceId: string };

/**
 * Each setting on its own, from the higher layer when it has it. A model belongs to its instance and options
 * to their model, so naming another leaves those of the lower layer behind.
 */
const over = (below: Setup, above: Layer): Setup => {
  const instanceId = above.instanceId ?? below.instanceId;
  const sameInstance = instanceId === below.instanceId;
  const model = above.model ?? (sameInstance ? below.model : undefined);
  return {
    instanceId,
    model,
    reasoning: above.reasoning ?? below.reasoning,
    options: { ...(sameInstance && model === below.model ? below.options : {}), ...above.options },
    instructions: above.instructions ?? below.instructions,
  };
};

const decodeArm = Schema.decodeUnknownResult(
  Schema.Struct({
    provider: Schema.optional(Schema.String),
    model: Schema.optional(Schema.String),
    reasoning: Schema.optional(ReasoningLevelSchema),
    agents: Schema.optional(Schema.Record(Schema.String, AgentSettings)),
  }),
  { onExcessProperty: "error" },
);

/** Only what says who answers and how, without the settings that nothing set. */
export const choiceOf = ({ agent, instanceId, model, reasoning, options = {} }: Setup & { readonly agent?: string | undefined }): AgentChoice => ({
  ...(agent === undefined ? {} : { agent }),
  instanceId,
  ...(model === undefined ? {} : { model }),
  ...(reasoning === undefined ? {} : { reasoning }),
  ...(Object.keys(options).length === 0 ? {} : { options }),
});

interface Chosen {
  readonly choice: AgentChoice;
  readonly instructions?: string | undefined;
}

/** The step's own options decide first, then what the arm sets for the agent, the agent, the arm's own settings, and the default. */
const choose = (arm: Schema.JsonObject, whom: Whom): Result.Result<Chosen, StepError> => {
  if (whom.thread) return Result.succeed({ choice: choiceOf(whom.thread) });
  return decodeArm({ provider: arm["provider"], model: arm["model"], reasoning: arm["reasoning"], agents: arm["agents"] }).pipe(
    Result.mapError(({ message }) => new StepError({ signature: "arm_malformed", message: `The arm's settings for agents cannot be used: ${message}` })),
    Result.map(({ provider, model, reasoning, agents: replacements = {} }) => {
      const { agent } = whom;
      const layers: ReadonlyArray<Layer> = [
        // A blank setting is one that is not set.
        { instanceId: provider?.trim() || undefined, model: model?.trim() || undefined, reasoning },
        agent ?? {},
        (agent && replacements[agent.name]) ?? {},
        whom,
      ];
      const setup = layers.reduce<Setup>(over, { instanceId: DEFAULT_INSTANCE });
      return { choice: choiceOf({ ...setup, agent: agent?.name }), instructions: setup.instructions };
    }),
  );
};

/** The capabilities a step asks its worker for. An arm that cannot be read is reported by the question itself. */
export const capabilitiesFor = (arm: Schema.JsonObject, needs: ReadonlyArray<string | Agent>, whom?: Whom): ReadonlyArray<string> => {
  const capabilityOf = (asked: Whom) => Result.match(choose(arm, asked), { onFailure: () => [], onSuccess: ({ choice }) => [`agent:${choice.instanceId}`] });
  return [...new Set([...(whom ? capabilityOf(whom) : []), ...needs.flatMap((need) => (typeof need === "string" ? [need] : capabilityOf({ agent: need })))])];
};

// What comes back.

/** The JSON in an answer that may wrap it in a sentence or a code fence. */
const jsonIn = (answer: string): string => {
  const start = answer.search(/[{[]/);
  return start < 0 ? answer.replaceAll(/^\s*```\w*|```\s*$/g, "") : answer.slice(start, Math.max(answer.lastIndexOf("}"), answer.lastIndexOf("]")) + 1);
};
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

const SavedAnswer = Schema.Struct({ value: Schema.Json, thread: AgentThreadSchema });
const savedAnswer = Schema.decodeUnknownOption(SavedAnswer);

const asText = (value: Schema.Json): string => (typeof value === "string" ? value : JSON.stringify(value));

const ask = <S extends AnswerSchema>(options: AgentOptions<S>) =>
  StepContext.use(({ arm, feedback, tools }) =>
    Effect.gen(function* () {
      const { returns, prompt, thread, timeoutSec } = options;
      const { choice, instructions } = yield* Effect.fromResult(choose(arm, options));
      const previous = feedback?.previous == null ? undefined : Option.match(savedAnswer(feedback.previous), { onNone: () => feedback.previous, onSome: ({ value }) => value });
      const reply = yield* tools.askAgent({
        ...choice,
        prompt: [
          ...(instructions ? [instructions] : []),
          prompt,
          ...(previous ? [`Your previous version:\n${asText(previous)}`] : []),
          ...(feedback ? [`It was sent back with this note:\n${feedback.note}`] : []),
          ...(returns ? [`Answer only with JSON that fits this JSON Schema:\n${JSON.stringify(Schema.toJsonSchemaDocument(returns))}`] : []),
        ].join("\n\n"),
        ...(thread ? { thread } : {}),
        ...(timeoutSec === undefined ? {} : { timeoutSec }),
      });
      const misfit = (why: string) =>
        new StepError({ signature: "answer_does_not_fit", message: `The agent's answer does not fit its schema: ${why}`, retryable: true });
      const json = returns ? yield* Effect.mapError(parseJson(jsonIn(reply.text)), ({ message }) => misfit(message)) : reply.text;
      const value: Answered<S> = yield* Effect.mapError(read<S>(returns, json), misfit);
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
      perform: Effect.map(ask(options), ({ json, thread }) => ({ value: { value: json, thread } })),
    }),
  ).pipe(
    Effect.flatMap((saved) =>
      Schema.decodeUnknownEffect(SavedAnswer)(saved).pipe(
        Effect.mapError(({ message }) => message),
        Effect.flatMap(({ value, thread }) => Effect.map(read<S>(options.returns, value), (read) => ({ value: read, thread }))),
        Effect.mapError((why) => new StepFailed({ step: name, signature: "value_unreadable", message: `"${name}" holds an answer that does not fit its schema: ${why}` })),
      ),
    ),
  );
