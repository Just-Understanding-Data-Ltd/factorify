/**
 * A step's agent as a language model of effect/ai, so that a step is written with `LanguageModel` and still asks as
 * `askAgent` does: on the agent's own sign-in or a key, with its fallbacks, its reserve and the journal.
 */
import { isRateLimitSignature } from "@factorify/media-core";
import { askedOf, putFiles, type Unaskable, wholeJsonIn, withConversation } from "@factorify/provider-core";
import { Effect, Option, Predicate, Schema, Stream } from "effect";
import { AiError, IdGenerator, LanguageModel, type Response } from "effect/ai";
import { type AgentToAsk, replyTo } from "./agent";
import { StepError } from "./journal";
import { StepContext } from "./runtime";

type Method = "generateText" | "streamText";

/** Where an error of effect/ai keeps the step's own failure, and an answer its conversation. */
const OURS = "factorify";
const Kept = Schema.Struct({ [OURS]: Schema.Struct(StepError.fields) });
const keptIn = Schema.decodeUnknownOption(Kept);

/** A step's failure as effect/ai tells it, so that what is written for effect/ai can wait for a limit or ask somebody else. */
const aiErrorOf = (method: Method, error: StepError, unaskable?: string): AiError.AiError => {
  const { signature, message: description, retryable } = error;
  const metadata = Schema.encodeSync(Kept)({ [OURS]: error });
  const told = (): AiError.AiErrorReason => {
    if (unaskable !== undefined) return new AiError.InvalidRequestError({ parameter: unaskable, description, metadata });
    if (isRateLimitSignature(signature)) return new AiError.RateLimitError({ metadata });
    if (signature === "agent_signed_out") return new AiError.AuthenticationError({ kind: "Unknown", description, metadata });
    return retryable ? new AiError.InternalProviderError({ description, metadata }) : new AiError.UnknownError({ description, metadata });
  };
  return AiError.make({ module: "Factorify", method, reason: told() });
};

/** What the step fails with: what the agent failed with, when it was the agent. */
const stepErrorOf = (error: AiError.AiError): StepError => {
  const kept = Predicate.hasProperty(error.reason, "metadata") ? keptIn(error.reason.metadata) : Option.none();
  if (Option.isSome(kept)) return new StepError(kept.value[OURS]);
  if (error.reason._tag === "StructuredOutputError") {
    return new StepError({ signature: "answer_does_not_fit", message: `The agent's answer does not fit its schema: ${error.message}`, retryable: true });
  }
  return new StepError({ signature: "language_model_failed", message: error.message, retryable: error.isRetryable });
};

/** Ask the agent what a request of effect/ai asks, and give its answer as that request reads it. */
const answerTo = (whom: AgentToAsk, method: Method, { prompt, tools, responseFormat }: LanguageModel.ProviderOptions) =>
  Effect.gen(function* () {
    const refused = ({ parameter, description }: Unaskable) => aiErrorOf(method, new StepError({ signature: "agent_request_unaskable", message: description }), parameter);
    // The shape of the answer is told with the question as every step tells it, so it is left out here.
    const { question, history, files } = yield* Effect.mapError(Effect.fromResult(askedOf({ prompt, tools, responseFormat: { type: "text" } })), refused);
    const { tools: ofStep } = yield* StepContext;
    yield* Effect.mapError(putFiles(whom.standing?.folder ?? ofStep.folder, files), refused);
    const fits = responseFormat.type === "json" ? responseFormat.schema : undefined;
    const { text, thread } = yield* Effect.mapError(replyTo({ ...whom, prompt: withConversation(history, question) }, fits), (error) => aiErrorOf(method, error));
    // effect/ai reads an object from the whole text, and an agent often says a word before it.
    return { text: fits ? wholeJsonIn(text) : text, thread };
  });

const END = { type: "finish", reason: "stop", usage: { inputTokens: {}, outputTokens: {} } } as const satisfies Response.PartEncoded;

/**
 * Lets what is written with `LanguageModel` of effect/ai ask an agent of this step:
 * `LanguageModel.generateObject({ prompt, schema }).pipe(throughAgent({ agent: Writer }))`.
 *
 * Whom to ask is said as for `askAgent`, and it is asked in the same way. A prompt with a conversation tells the
 * agent what was said before, and its pictures and files are put in the folder the agent works in. Tools are lent with `tools`, since an agent calls them within its turn, and a stream
 * has the whole answer once the agent gave it. The step fails with what the agent failed with.
 */
export const throughAgent =
  (whom: AgentToAsk) =>
  <A, E, R>(ask: Effect.Effect<A, E | AiError.AiError, R>) =>
    Effect.gen(function* () {
      const context = yield* Effect.context<StepContext>();
      const model = yield* LanguageModel.make({
        generateText: (options) =>
          Effect.map(Effect.provideContext(answerTo(whom, "generateText", options), context), ({ text }) => [{ type: "text", text }, END]),
        streamText: (options) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const { text } = yield* Effect.provideContext(answerTo(whom, "streamText", options), context);
              const id = yield* (yield* IdGenerator.IdGenerator).generateId();
              return Stream.fromIterable<Response.StreamPartEncoded>([{ type: "text-start", id }, { type: "text-delta", id, delta: text }, { type: "text-end", id }, END]);
            }),
          ),
      });
      return yield* Effect.provideService(ask, LanguageModel.LanguageModel, model);
    }).pipe(Effect.catchIf(AiError.isAiError, (error) => Effect.fail(stepErrorOf(error))));
