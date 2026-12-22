/** Any service with OpenAI's chat completions API: OpenAI itself, OpenRouter, Ollama, vLLM and others. */
import { Effect, Option, Schema, Stream } from "effect";
import { type NormalizedLineOutput, isRateLimitMsg, messageEvent, usageEvents } from "./stream-line";
import type { HttpAgentProvider } from "./provider";

export const openAiCompatProvider: HttpAgentProvider = {
  kind: "http",
  protocol: "openai-compat",
  providerId: "openai-compat",
  displayName: "OpenAI-Compatible",
  defaultModel: "gpt-4o-mini",
};

const OPENAI_BASE_URL = "https://api.openai.com/v1";

export interface ChatMessage {
  readonly role: "user" | "assistant";
  readonly content: string;
}

export interface ChatTurnRequest {
  readonly turnId: string;
  readonly model: string;
  /** The whole conversation, oldest first, ending with the message to answer. */
  readonly messages: ReadonlyArray<ChatMessage>;
  /** The service's address up to its version, e.g. `http://127.0.0.1:11434/v1`; OpenAI's when absent. */
  readonly baseUrl?: string | undefined;
  /** Sent only to baseUrl. A local service may need none. */
  readonly apiKey?: string | undefined;
  readonly signal: AbortSignal;
  readonly onOutput: (output: NormalizedLineOutput) => void;
}

export interface ChatTurnResult {
  readonly ok: boolean;
  readonly text: string;
  readonly rateLimited: boolean;
}

const Chunk = Schema.fromJsonString(
  Schema.Struct({
    choices: Schema.optional(
      Schema.Array(Schema.Struct({ delta: Schema.optional(Schema.Struct({ content: Schema.optional(Schema.NullOr(Schema.String)) })) })),
    ),
    usage: Schema.optional(Schema.NullOr(Schema.Struct({ total_tokens: Schema.optionalKey(Schema.Number) }))),
    error: Schema.optional(Schema.Struct({ message: Schema.String })),
  }),
);
const decodeChunk = Schema.decodeUnknownOption(Chunk);
const decodeError = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.Union([Schema.String, Schema.Struct({ message: Schema.String })]) })),
);

const failed = (text: string, status = 0): ChatTurnResult => ({ ok: false, text, rateLimited: status === 429 || isRateLimitMsg(text) });

const requestError = <E>(cause: E) => failed(`Request failed: ${cause instanceof Error ? cause.message : String(cause)}`);

/** The JSON of a server-sent event line; undefined for blank lines, comments and the closing [DONE]. */
const eventData = (line: string): string | undefined => {
  const data = /^data:\s*(.+)$/.exec(line)?.[1];
  return data === "[DONE]" ? undefined : data;
};

/** Ask for one streamed answer. Every failure is a result, with what the service said. */
export const runChatTurn = (request: ChatTurnRequest, fetchFn: typeof fetch = fetch): Effect.Effect<ChatTurnResult> =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: () =>
        fetchFn(`${(request.baseUrl ?? OPENAI_BASE_URL).replace(/\/+$/, "")}/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...(request.apiKey ? { Authorization: `Bearer ${request.apiKey}` } : {}) },
          body: JSON.stringify({ model: request.model, messages: request.messages, stream: true, stream_options: { include_usage: true } }),
          signal: request.signal,
          // A redirect could carry the conversation to another host.
          redirect: "error",
        }),
      catch: requestError,
    });
    const { body } = response;
    if (!response.ok || !body) {
      const text = (yield* Effect.tryPromise({ try: () => response.text(), catch: requestError })).slice(0, 2_000);
      const said = Option.match(decodeError(text), {
        onNone: () => text,
        onSome: ({ error }) => (typeof error === "string" ? error : error.message),
      });
      return failed(`HTTP ${response.status}: ${said || "no answer"}`, response.status);
    }
    let answer = "";
    yield* Stream.fromReadableStream({ evaluate: () => body, onError: requestError }).pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) => {
        const chunk = Option.getOrUndefined(decodeChunk(eventData(line)));
        if (chunk?.error) return Effect.fail(failed(chunk.error.message));
        return Effect.sync(() => {
          const delta = chunk?.choices?.[0]?.delta?.content;
          if (delta) {
            answer += delta;
            request.onOutput({ assistantDelta: delta, events: [messageEvent(request.turnId, delta, { append: true })] });
          }
          const usage = usageEvents(request.turnId, chunk?.usage ?? undefined);
          if (usage.length > 0) request.onOutput({ events: usage });
        });
      }),
    );
    return answer.trim() ? { ok: true, text: answer.trim(), rateLimited: false } : failed("The model answered with no text");
  }).pipe(Effect.catch((failure) => Effect.succeed(failure)));
