/**
 * A step's agent as a `LanguageModel` of `effect/ai`, so that any step is written with standard `effect/ai`
 * (`LanguageModel.generateText`, `LanguageModel.generateObject`, `LanguageModel.streamText`, `Chat`, `Tool`, `Toolkit`)
 * and runs on Factorify's OAuth sign-ins or API-key providers, with fallbacks, reserves, and the durable journal.
 */
import { isRateLimitSignature } from "@factorify/media-core";
import {
  askedOf,
  contextTurnTools,
  jsonFitting,
  putFiles,
  type TurnTool,
  type Unaskable,
  withConversation,
} from "@factorify/provider-core";
import { Effect, Layer, Option, Predicate, Result, Schema, Stream } from "effect";
import { AiError, IdGenerator, LanguageModel, type Response, type Tool } from "effect/ai";
import { type AgentToAsk, askChosen, askInTurn, replyTo } from "./agent";
import { type AgentReply, StepError } from "./journal";
import { type AgentChoice, type AgentThread, AgentThreadSchema } from "./protocol";
import { StepContext } from "./runtime";
import { choose } from "./settings";

type Method = "generateText" | "streamText";

/** Where an error of effect/ai keeps the step's own failure, and an answer keeps its conversation thread. */
const OURS = "factorify";
const KeptError = Schema.Struct({ [OURS]: Schema.Struct(StepError.fields) });
const keptErrorIn = Schema.decodeUnknownOption(KeptError);
const KeptThread = Schema.Struct({ [OURS]: Schema.Struct({ thread: AgentThreadSchema }) });
const keptThreadIn = Schema.decodeUnknownOption(KeptThread);

/** A step's failure as effect/ai tells it, so that what is written for effect/ai can wait for a limit or ask somebody else. */
const aiErrorOf = (method: Method, error: StepError, unaskable?: string): AiError.AiError => {
  const { signature, message: description, retryable } = error;
  const metadata = Schema.encodeSync(KeptError)({ [OURS]: error });
  const told = (): AiError.AiErrorReason => {
    if (unaskable !== undefined) return new AiError.InvalidRequestError({ parameter: unaskable, description, metadata });
    if (isRateLimitSignature(signature)) return new AiError.RateLimitError({ metadata });
    if (signature === "agent_signed_out") return new AiError.AuthenticationError({ kind: "Unknown", description, metadata });
    return retryable ? new AiError.InternalProviderError({ description, metadata }) : new AiError.UnknownError({ description, metadata });
  };
  return AiError.make({ module: "Factorify", method, reason: told() });
};

/** What the step fails with: what the agent failed with when it came from Factorify, or a mapped failure from any other `LanguageModel`. */
export const stepErrorOf = (error: AiError.AiError): StepError => {
  const kept = Predicate.hasProperty(error.reason, "metadata") ? keptErrorIn(error.reason.metadata) : Option.none();
  if (Option.isSome(kept)) return new StepError(kept.value[OURS]);
  if (error.reason._tag === "StructuredOutputError") {
    return new StepError({ signature: "answer_does_not_fit", message: `The agent's answer does not fit its schema: ${error.message}`, retryable: true });
  }
  return new StepError({ signature: "language_model_failed", message: error.message, retryable: error.isRetryable });
};

/** Classify an `Unaskable` tool/request refusal into the step signature that callers and tests expect. */
const refusalSignature = ({ parameter, description }: Unaskable): string =>
  parameter === "toolkit" &&
  (description.startsWith("A tool cannot be named ") ||
    description.startsWith("The agent is given two tools named ") ||
    description.startsWith("The input of the tool "))
    ? "tool_malformed"
    : "agent_request_unaskable";

type TurnRunner = (prompt: string, fits: Schema.Top | undefined, extraTools: ReadonlyArray<TurnTool>) => Effect.Effect<AgentReply, StepError, StepContext>;

/** Ask the agent what a request of effect/ai asks, resolving any `Toolkit` handlers from the Effect context. */
const answerTo = (
  whom: AgentToAsk,
  method: Method,
  { prompt, tools, toolChoice, responseFormat }: LanguageModel.ProviderOptions,
  runTurn: TurnRunner,
) =>
  Effect.gen(function* () {
    const refused = (unaskable: Unaskable) =>
      aiErrorOf(method, new StepError({ signature: refusalSignature(unaskable), message: unaskable.description }), unaskable.parameter);
    // The shape of the answer is told with the question as every step tells it, so it is left out here.
    const { question, history, files } = yield* Effect.mapError(Effect.fromResult(askedOf({ prompt, responseFormat: { type: "text" } })), refused);
    const lent = yield* Effect.mapError(contextTurnTools(tools, toolChoice), refused);
    const { tools: ofStep } = yield* StepContext;
    yield* Effect.mapError(putFiles(whom.standing?.folder ?? ofStep.folder, files), refused);
    const fits = responseFormat.type === "json" ? responseFormat.schema : undefined;
    const { text, thread } = yield* Effect.mapError(runTurn(withConversation(history, question), fits, lent), (error) => aiErrorOf(method, error));
    // effect/ai reads an object from the whole text, and an agent often says a word or footnote before it.
    return { text: fits ? jsonFitting(text, fits) : text, thread };
  });

const finishPart = (thread: AgentThread) =>
  ({
    type: "finish",
    reason: "stop",
    usage: { inputTokens: {}, outputTokens: {} },
    metadata: Schema.encodeSync(KeptThread)({ [OURS]: { thread } }),
  }) as const satisfies Response.PartEncoded & Response.StreamPartEncoded;

/** Build a `LanguageModel` wired to `runTurn`, preserving the caller's Effect context (tool layers, FileSystem, etc.) alongside `StepContext`. */
const makeAgentLanguageModel = (whom: AgentToAsk, runTurn: TurnRunner) =>
  Effect.gen(function* () {
    const stepContext = yield* StepContext;
    const withStep = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, Exclude<R, StepContext>> =>
      Effect.provideService(effect, StepContext, stepContext);
    return yield* LanguageModel.make({
      generateText: (options) =>
        Effect.map(withStep(answerTo(whom, "generateText", options, runTurn)), ({ text, thread }) => [{ type: "text", text }, finishPart(thread)]),
      streamText: (options) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const { text, thread } = yield* withStep(answerTo(whom, "streamText", options, runTurn));
            const id = yield* (yield* IdGenerator.IdGenerator).generateId();
            return Stream.fromIterable<Response.StreamPartEncoded>([
              { type: "text-start", id },
              { type: "text-delta", id, delta: text },
              { type: "text-end", id },
              finishPart(thread),
            ]);
          }),
        ),
    });
  });

/**
 * Extract the durable `AgentThread` from a `LanguageModel.generateText` or `LanguageModel.generateObject`
 * response produced by `throughAgent` or `agentModel`, to continue the same provider session in a later turn
 * (`throughAgent({ thread })`) or inspect `thread.standsInFor`.
 */
export const agentThread = <Tools extends Record<string, Tool.Any>, Mode extends Response.ToolParametersMode>(
  response: LanguageModel.GenerateTextResponse<Tools, Mode>,
): AgentThread | undefined => {
  for (const part of response.content) {
    if (part.type !== "finish") continue;
    const kept = keptThreadIn(part.metadata);
    if (Option.isSome(kept)) return kept.value[OURS].thread;
  }
  return undefined;
};

/**
 * A standard Effect `Layer` that provides `LanguageModel.LanguageModel` backed by a Factorify agent
 * (OAuth sign-in or API key, with its arm settings, fallbacks, reserves, toolkits, and journal).
 *
 * Use it anywhere an `effect/ai` program expects `LanguageModel.LanguageModel`, or swap it out for any other
 * `effect/ai` provider layer (such as `@effect/ai-openai`, `@effect/ai-anthropic`, or a test fake).
 */
export const agentModel = (whom: AgentToAsk): Layer.Layer<LanguageModel.LanguageModel, never, StepContext> =>
  Layer.effect(
    LanguageModel.LanguageModel,
    makeAgentLanguageModel(whom, (prompt, fits, extraTools) => replyTo({ ...whom, prompt }, fits, extraTools)),
  );

/**
 * Run any `effect/ai` program (`LanguageModel.generateText`, `LanguageModel.generateObject`, `LanguageModel.streamText`, `Chat`)
 * through a Factorify agent:
 *
 *     LanguageModel.generateObject({ prompt, schema: Facts, toolkit: MyTools }).pipe(
 *       Effect.provide(MyTools.toLayer(handlers)),
 *       throughAgent({ agent: Researcher }),
 *     )
 *
 * Pass a callback `(who: AgentChoice) => ...` when the prompt or toolkit depends on which provider/fallback answers
 * (for example, omitting a toolkit when a fallback does not support tools). `AiError` failures are mapped back to `StepError`.
 */
export const throughAgent =
  (whom: AgentToAsk) =>
  <A, E, R>(
    ask: Effect.Effect<A, E | AiError.AiError, R> | ((who: AgentChoice) => Effect.Effect<A, E | AiError.AiError, R>),
  ) => {
    if (typeof ask !== "function") {
      return Effect.gen(function* () {
        const model = yield* makeAgentLanguageModel(whom, (prompt, fits, extraTools) => replyTo({ ...whom, prompt }, fits, extraTools));
        return yield* Effect.provideService(ask, LanguageModel.LanguageModel, model);
      }).pipe(Effect.catchIf(AiError.isAiError, (error) => Effect.fail(stepErrorOf(error))));
    }
    return Effect.gen(function* () {
      const { arm, tools } = yield* StepContext;
      const chosen = yield* Effect.fromResult(Result.mapError(choose(arm, whom), (message) => new StepError({ signature: "arm_malformed", message })));
      return yield* askInTurn(whom.standing ? { ...chosen, fallbacks: [] } : chosen, tools, (who, more, isTakingOver) =>
        Effect.gen(function* () {
          const model = yield* makeAgentLanguageModel(whom, (prompt, fits, extraTools) =>
            askChosen({ options: { ...whom, prompt }, who, more, isTakingOver, instructions: chosen.instructions, fits, extraTools }),
          );
          return yield* Effect.provideService(ask(who), LanguageModel.LanguageModel, model).pipe(
            Effect.catchIf(AiError.isAiError, (error) => Effect.fail(stepErrorOf(error))),
          );
        }),
      );
    });
  };
