/**
 * Any agent as a language model of effect/ai, so that what is written for effect/ai runs on an agent's own sign-in.
 * A turn's folder, settings, tools and conversation are no part of effect/ai: whoever makes the model gives them.
 */
import { Effect, Option, Queue, Schema, Stream } from "effect";
import { AiError, IdGenerator, LanguageModel, type Response } from "effect/ai";
import { askedToFit, wholeJsonIn } from "./answer-text";
import { type AgentProvider, type ChatMessage, type TurnFailure, type TurnRequest, type TurnResult, withConversation } from "./contract";

/** Everything of a turn but the question, which the prompt of effect/ai brings. */
export interface ModelTurn extends Omit<TurnRequest, "turnId" | "prompt" | "history" | "answerSchema" | "onOutput"> {
  /** Told of everything the agent says and does, as any turn's caller is. */
  readonly onOutput?: TurnRequest["onOutput"] | undefined;
}

type Method = "generateText" | "streamText";

/**
 * A turn's failure as effect/ai tells it: a caller can wait for a limit or ask somebody else without reading a message.
 * What the turn itself said of it is kept under the provider's id.
 */
export const aiErrorOf = ({ info }: AgentProvider, method: Method, failure: TurnFailure): AiError.AiError => {
  const { reason, message: description, retryable, said, exitCode } = failure;
  const metadata = { [info.id]: { reason, message: description, retryable, ...(said === undefined ? {} : { said }), ...(exitCode === undefined ? {} : { exitCode }) } };
  const told = (): AiError.AiErrorReason => {
    if (reason === "rate_limited") return new AiError.RateLimitError({ metadata });
    if (reason === "signed_out") return new AiError.AuthenticationError({ kind: "Unknown", description, metadata });
    if (reason === "refused") return new AiError.ContentPolicyError({ description, metadata });
    if (reason === "unsupported") return new AiError.InvalidRequestError({ description, metadata });
    // Of the errors that say nothing more, effect/ai tries only this one again.
    return retryable ? new AiError.InternalProviderError({ description, metadata }) : new AiError.UnknownError({ description, metadata });
  };
  return AiError.make({ module: info.displayName, method, reason: told() });
};

const decodeObject = Schema.decodeUnknownOption(Schema.JsonObject);

/** The JSON Schema of an answer, as a turn takes it. Undefined for one that cannot be written as JSON Schema: the prompt says it then. */
const answerSchemaOf = (schema: Schema.Top): Schema.JsonObject | undefined =>
  Option.liftThrowable(() => Schema.toJsonSchemaDocument(schema))().pipe(
    Option.flatMap(({ schema: itself, definitions }) => decodeObject({ ...itself, ...(Object.keys(definitions).length > 0 ? { $defs: definitions } : {}) })),
    Option.getOrUndefined,
  );

/** The turn that a request of effect/ai asks for. An agent reads text, and is lent its tools with the turn. */
const turnOf = (provider: AgentProvider, turn: ModelTurn, method: Method, { prompt, tools, responseFormat }: LanguageModel.ProviderOptions) =>
  Effect.gen(function* () {
    const refuse = (parameter: string, description: string) =>
      AiError.make({ module: provider.info.displayName, method, reason: new AiError.InvalidRequestError({ parameter, description }) });
    if (tools.length > 0) return yield* refuse("toolkit", "An agent calls its tools itself, within its turn. Lend it them with the turn, as `tools`");
    const system: Array<string> = [];
    const talk: Array<ChatMessage> = [];
    for (const message of prompt.content) {
      if (message.role === "system") {
        system.push(message.content);
        continue;
      }
      const texts = message.role === "tool" ? [] : message.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
      if (message.role === "tool" || texts.length !== message.content.length) return yield* refuse("prompt", "An agent is asked in text. Put files in the folder of its turn");
      talk.push({ role: message.role, content: texts.join("") });
    }
    const last = talk.at(-1);
    if (last?.role !== "user") return yield* refuse("prompt", "The prompt has to end with what the user asks");
    const history = talk.slice(0, -1);
    const question = [...system, last.content, ...(responseFormat.type === "json" ? [askedToFit(responseFormat.schema)] : [])].join("\n\n");
    const ids = yield* IdGenerator.IdGenerator;
    return {
      ...turn,
      turnId: yield* ids.generateId(),
      // One that keeps its own conversations does not read `history`.
      prompt: turn.conversation === undefined && provider.capabilities.resume ? withConversation(history, question) : question,
      history,
      ...(responseFormat.type === "json" ? { answerSchema: answerSchemaOf(responseFormat.schema) } : {}),
    };
  });

const whole = (count: number | undefined): number | undefined => (count === undefined ? undefined : Math.round(count));

/** How a turn ended. What the agent did not count is left out, and never 0. */
const endOf = ({ info }: AgentProvider, model: string, { nativeSessionId, model: answeredBy, tokens, usage, costMillicents }: TurnResult) =>
  [
    { type: "response-metadata", id: nativeSessionId, modelId: answeredBy ?? model },
    {
      type: "finish",
      reason: "stop",
      usage: {
        inputTokens: tokens
          ? { uncached: whole(tokens.input), cacheRead: whole(tokens.cacheRead), cacheWrite: whole(tokens.cacheWrite), total: whole(tokens.input + tokens.cacheRead + tokens.cacheWrite) }
          : {},
        outputTokens: { total: whole(tokens?.output), reasoning: whole(usage?.reasoningTokens) },
      },
      ...(costMillicents === undefined ? {} : { metadata: { [info.id]: { costMillicents } } }),
    },
  ] satisfies ReadonlyArray<Response.PartEncoded>;

export const languageModelOf = (provider: AgentProvider, turn: ModelTurn): Effect.Effect<LanguageModel.LanguageModel> =>
  LanguageModel.make({
    generateText: (options) =>
      Effect.gen(function* () {
        const request = yield* turnOf(provider, turn, "generateText", options);
        const result = yield* Effect.mapError(provider.runTurn({ ...request, onOutput: turn.onOutput ?? (() => undefined) }), (failure) => aiErrorOf(provider, "generateText", failure));
        // effect/ai reads an object from the whole text, and an agent often says a word before it.
        const text = options.responseFormat.type === "json" ? wholeJsonIn(result.text) : result.text;
        return [{ type: "text", text }, ...endOf(provider, turn.model, result)];
      }),
    streamText: (options) =>
      Stream.callback<Response.StreamPartEncoded, AiError.AiError, IdGenerator.IdGenerator>((parts) =>
        Effect.gen(function* () {
          const request = yield* turnOf(provider, turn, "streamText", options);
          const id = request.turnId;
          let saidSomething = false;
          const say = (delta: string) => {
            if (!saidSomething) Queue.offerUnsafe(parts, { type: "text-start", id });
            saidSomething = true;
            Queue.offerUnsafe(parts, { type: "text-delta", id, delta });
          };
          const onOutput: TurnRequest["onOutput"] = (output) => {
            if (output.assistantDelta) say(output.assistantDelta);
            turn.onOutput?.(output);
          };
          const result = yield* Effect.mapError(provider.runTurn({ ...request, onOutput }), (failure) => aiErrorOf(provider, "streamText", failure));
          // Some agents say their answer only at the end.
          if (!saidSomething) say(result.text);
          yield* Queue.offerAll(parts, [{ type: "text-end", id }, ...endOf(provider, turn.model, result)]);
          yield* Queue.end(parts);
        }).pipe(Effect.catch((error) => Queue.fail(parts, error))),
      ),
  });
