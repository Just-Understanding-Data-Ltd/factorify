/** Any service with OpenAI's chat completions API: OpenAI itself, OpenRouter, Ollama, vLLM and others. */
import {
  type AgentProvider,
  imagesRefused,
  makeTurnLog,
  messageEvent,
  millicentsOf,
  modelsPerInstance,
  type OptionDescriptor,
  type ProviderModel,
  type ProviderSetup,
  REASONING_LEVELS,
  reasoningOption,
  reasonOf,
  settingsFor,
  type TurnFailure,
  turnFailure,
  type TurnLog,
  type TurnRequest,
  type TurnResult,
  type TurnSettings,
  usageEvents,
} from "@tx-agent-kit/provider-core";
import { Effect, Option, Schema, Stream } from "effect";
import { openAiCompatInfo } from "./info";

const OPENAI_BASE_URL = "https://api.openai.com/v1";

const EFFORT = "reasoning_effort";
const effortOption = (levels: ReadonlyArray<string>, defaultLevel?: string | null): OptionDescriptor =>
  reasoningOption(EFFORT, "Reasoning effort", levels.map((id) => ({ id })), defaultLevel);

/** OpenAI's own list has only ids. OpenRouter's says what each model takes. */
const decodeModels = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      data: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          name: Schema.optional(Schema.NullOr(Schema.String)),
          supported_parameters: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
          reasoning: Schema.optional(
            Schema.NullOr(
              Schema.Struct({
                /** Null for every level; absent when none can be chosen. */
                supported_efforts: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
                default_effort: Schema.optional(Schema.NullOr(Schema.String)),
                mandatory: Schema.optional(Schema.NullOr(Schema.Boolean)),
              }),
            ),
          ),
        }),
      ),
    }),
  ),
);
type ListedModel = Option.Option.Value<ReturnType<typeof decodeModels>>["data"][number];

/** The settings a service says a model has; undefined when it does not say. */
const optionsOf = ({ reasoning, supported_parameters: parameters }: ListedModel): ReadonlyArray<OptionDescriptor> | undefined => {
  if (!reasoning) return parameters && !parameters.includes("reasoning") && !parameters.includes(EFFORT) ? [] : undefined;
  const { supported_efforts: efforts, default_effort: defaultEffort, mandatory } = reasoning;
  if (efforts === undefined) return [];
  const levels = (efforts ?? REASONING_LEVELS).filter((level) => !(mandatory && level === "none"));
  return levels.length > 0 ? [effortOption(levels, defaultEffort)] : [];
};

const Chunk = Schema.fromJsonString(
  Schema.Struct({
    choices: Schema.optional(
      Schema.Array(
        Schema.Struct({
          delta: Schema.optional(Schema.Struct({ content: Schema.optional(Schema.NullOr(Schema.String)) })),
          finish_reason: Schema.optional(Schema.NullOr(Schema.String)),
        }),
      ),
    ),
    /** `cost` is OpenRouter's, in US dollars. */
    usage: Schema.optional(
      Schema.NullOr(Schema.Struct({ total_tokens: Schema.optionalKey(Schema.Number), cost: Schema.optional(Schema.NullOr(Schema.Number)) })),
    ),
    error: Schema.optional(Schema.Struct({ message: Schema.String })),
  }),
);
const decodeChunk = Schema.decodeUnknownOption(Chunk);
const decodeError = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.Union([Schema.String, Schema.Struct({ message: Schema.String })]) })),
);

const failed = (message: string): TurnFailure => turnFailure(reasonOf(message) ?? "failed", message);

const refusedBy = (status: number, message: string): TurnFailure => {
  if (status === 429) return turnFailure("rate_limited", message);
  if (status === 401 || status === 403) return turnFailure("signed_out", message);
  return turnFailure(reasonOf(message) ?? "failed", message, { retryable: status === 408 || status >= 500 });
};

const hasCode = Schema.is(Schema.Struct({ cause: Schema.Struct({ code: Schema.String }) }));

/** The service could not be reached, or stopped answering. fetch itself says only that it failed; its cause has a code that says why. */
const requestError = <E>(cause: E): TurnFailure =>
  turnFailure("failed", `Request failed: ${cause instanceof Error ? cause.message : String(cause)}${hasCode(cause) ? ` (${cause.cause.code})` : ""}`, { retryable: true });

/** What a server-sent event line carries; undefined for blank lines and comments. */
const eventData = (line: string): string | undefined => /^data:\s*(.+)$/.exec(line)?.[1]?.trim();

/** Why an answer that ended is not the whole answer; undefined when it is. */
const cutShort = (ended: string | undefined, log: TurnLog): TurnFailure | undefined => {
  const details = { ...log.facts(), said: log.answer() || undefined };
  if (ended === undefined) return turnFailure("failed", "The service stopped in the middle of its answer", { ...details, retryable: true });
  if (ended === "content_filter") return turnFailure("refused", "The service held back the rest of the answer", details);
  return ended === "length" ? turnFailure("failed", "The model stopped before it was done (length)", details) : undefined;
};

/** Without the key, which an error may repeat. */
const withoutKey = ({ apiKey }: ProviderSetup, message: string): string => (apiKey ? message.replaceAll(apiKey, "[key]") : message);

/** Call the service at the operator's address with the operator's key. */
const call = (setup: ProviderSetup, path: string, signal: AbortSignal, body?: string): Effect.Effect<Response, TurnFailure> =>
  Effect.tryPromise({
    try: () => {
      const { baseUrl, apiKey } = setup;
      return fetch(`${(baseUrl ?? OPENAI_BASE_URL).replace(/\/+$/, "")}/${path}`, {
        ...(body === undefined ? {} : { method: "POST", body }),
        headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
        signal,
        // A redirect could carry the conversation and its key to another host.
        redirect: "error",
      });
    },
    catch: (cause) => turnFailure("failed", withoutKey(setup, requestError(cause).message), { retryable: true }),
  });
const textOf = (response: Response) => Effect.tryPromise({ try: () => response.text(), catch: requestError });

/** Aborting also ends an answer that is still being read. */
const abortable = <A>(use: (signal: AbortSignal) => Effect.Effect<A, TurnFailure>): Effect.Effect<A, TurnFailure> =>
  Effect.acquireUseRelease(
    Effect.sync(() => new AbortController()),
    (stop) => use(stop.signal),
    (stop) => Effect.sync(() => stop.abort()),
  );

const listModels = (setup: ProviderSetup): Effect.Effect<ReadonlyArray<ProviderModel>, TurnFailure> =>
  abortable((signal) =>
    Effect.gen(function* () {
      const response = yield* call(setup, "models", signal);
      const listed = response.ok ? Option.getOrUndefined(decodeModels(yield* textOf(response))) : undefined;
      if (listed === undefined) return yield* turnFailure("failed", `The service did not list its models (HTTP ${response.status})`, { retryable: true });
      return listed.data.map((model) => {
        const options = optionsOf(model);
        return { id: model.id, label: model.name ?? model.id, ...(options ? { options } : {}) };
      });
    }),
  ).pipe(Effect.timeoutOrElse({ duration: "20 seconds", orElse: () => Effect.fail(turnFailure("timed_out", "The service took too long to list its models")) }));

/** Ask for one streamed answer to the whole conversation. */
const ask = (request: TurnRequest, settings: TurnSettings, signal: AbortSignal): Effect.Effect<TurnResult, TurnFailure> =>
  Effect.gen(function* () {
    const { setup, turnId } = request;
    const log = makeTurnLog(request.onOutput);
    const response = yield* call(
      setup,
      "chat/completions",
      signal,
      JSON.stringify({
        model: request.model,
        messages: [...(request.history ?? []), { role: "user", content: request.prompt }],
        stream: true,
        stream_options: { include_usage: true },
        ...(settings[EFFORT] === undefined ? {} : { reasoning_effort: settings[EFFORT] }),
      }),
    );
    const { body } = response;
    let ended: string | undefined;
    if (!response.ok || !body) {
      const text = (yield* textOf(response)).slice(0, 2_000);
      const said = Option.match(decodeError(text), {
        onNone: () => text,
        onSome: ({ error }) => (typeof error === "string" ? error : error.message),
      });
      return yield* refusedBy(response.status, `HTTP ${response.status}: ${withoutKey(setup, said) || "no answer"}`);
    }
    yield* Stream.fromReadableStream({ evaluate: () => body, onError: requestError }).pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) => {
        const data = eventData(line);
        const chunk = Option.getOrUndefined(decodeChunk(data));
        if (chunk?.error) return Effect.fail(failed(withoutKey(setup, chunk.error.message)));
        return Effect.sync(() => {
          const choice = chunk?.choices?.[0];
          ended = choice?.finish_reason ?? ended ?? (data === "[DONE]" ? "stop" : undefined);
          const delta = choice?.delta?.content;
          if (delta) log.add({ assistantDelta: delta, events: [messageEvent(turnId, delta, { append: true })] });
          if (!chunk?.usage) return;
          const { cost, ...usage } = chunk.usage;
          log.add({ events: usageEvents(turnId, usage), ...(typeof cost === "number" ? { costMillicents: millicentsOf(cost) } : {}) });
        });
      }),
    );
    const short = cutShort(ended, log);
    if (short) return yield* short;
    const text = log.answer();
    return text ? { ...log.facts(), text } : yield* turnFailure("failed", "The model answered with no text", log.facts());
  });

const models = modelsPerInstance(({ setup }) => listModels(setup));
/** For a service that lists models without their settings. One that does not take a level answers with an error, which is told. */
const fallbackOptions = [effortOption(REASONING_LEVELS)];

export const openAiCompatProvider: AgentProvider = {
  info: openAiCompatInfo,
  capabilities: { resume: false, fork: false, images: false, models: true },
  // Without an address or a key there is nowhere this conversation was meant to go.
  missingSetup: ({ baseUrl, apiKey }) => (baseUrl || apiKey ? undefined : "it has no base URL or API key"),
  // There is no program to look for: a service can be called from any machine.
  isPresent: () => Effect.succeed(true),
  models,
  fallbackOptions,
  runTurn: (request) =>
    imagesRefused(openAiCompatInfo.displayName, request.images) ??
    settingsFor({ displayName: openAiCompatInfo.displayName, models: models(request), fallbackOptions }, request.model, request).pipe(
      Effect.flatMap((settings) => abortable((signal) => ask(request, settings, signal))),
    ),
};
