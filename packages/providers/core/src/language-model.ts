/**
 * Any agent as a language model of effect/ai, so that what is written for effect/ai runs on an agent's own sign-in.
 * A turn's folder, settings, tools and conversation are no part of effect/ai: whoever makes the model gives them.
 * A picture or a file of a prompt is put in that folder, where the agent opens it.
 */
import { Cause, Context, Effect, FileSystem, Option, Predicate, Queue, Result, Schema, Stream } from "effect";
import { AiError, IdGenerator, LanguageModel, type Prompt, type Response, Tool, Toolkit } from "effect/ai";
import { Base64 } from "effect/encoding";
import { askedToFit, jsonFitting } from "./answer-text";
import { type AgentProvider, type ChatMessage, type TurnFailure, type TurnRequest, type TurnResult, type TurnTool, withConversation } from "./contract";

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

/** Why an agent cannot be asked what a request of effect/ai asks, by the parameter that is in the way. */
export interface Unaskable {
  readonly parameter: string;
  readonly description: string;
}

/** A file of a prompt, to be put where the agent reads it. */
export interface AskedFile {
  /** Where it goes, from the folder the agent works in. */
  readonly path: string;
  readonly bytes: Uint8Array;
}

/** Told apart by what is in them, so that two turns in one folder never write over each other's file. */
const markOf = (bytes: Uint8Array): string => {
  let hash = 0x811c9dc5;
  for (const byte of bytes) hash = Math.imul(hash ^ byte, 0x01000193);
  return (hash >>> 0).toString(16).padStart(8, "0");
};

const plainName = (name: string): string => name.replaceAll(/[^A-Za-z0-9._-]+/g, "_");

/** Where a file of a prompt goes, and what the agent is told of it. One that is on the web stays there. */
const placed = ({ mediaType, fileName, data }: Prompt.FilePart): Result.Result<{ readonly told: string; readonly file?: AskedFile }, Unaskable> => {
  const onTheWeb = (address: string) => Result.succeed({ told: `There is a file for you at ${address} (${mediaType}).` });
  if (data instanceof URL) return onTheWeb(data.href);
  if (typeof data === "string" && /^https?:\/\//.test(data)) return onTheWeb(data);
  const bytes = typeof data === "string" ? Base64.decode(data) : Result.succeed(data);
  if (Result.isFailure(bytes)) return Result.fail({ parameter: "prompt", description: `A file of the prompt is neither base64 nor an address: ${bytes.failure.message}` });
  const name = plainName(fileName ?? `file.${mediaType.split("/").at(-1) ?? "bin"}`);
  const path = `attached/${markOf(bytes.success)}-${name}`;
  return Result.succeed({ told: `There is a file for you in the folder you work in: "${path}" (${mediaType}). Open it to see it.`, file: { path, bytes: bytes.success } });
};

/**
 * What a request of effect/ai asks an agent, which reads text and calls its tools itself: the question, what was
 * said before, and the pictures and other files of the prompt, which the agent opens from its folder.
 */
export const askedOf = ({
  prompt,
  responseFormat,
}: Pick<LanguageModel.ProviderOptions, "prompt" | "responseFormat">): Result.Result<
  { readonly question: string; readonly history: ReadonlyArray<ChatMessage>; readonly files: ReadonlyArray<AskedFile> },
  Unaskable
> => {
  const system: Array<string> = [];
  const talk: Array<ChatMessage> = [];
  const files: Array<AskedFile> = [];
  for (const message of prompt.content) {
    if (message.role === "system") {
      system.push(message.content);
      continue;
    }
    if (message.role === "tool") return Result.fail({ parameter: "prompt", description: "An agent calls its tools itself, so a prompt for it has no answers of tools" });
    const said: Array<string> = [];
    for (const part of message.content) {
      if (part.type === "text") {
        said.push(part.text);
        continue;
      }
      if (part.type !== "file") return Result.fail({ parameter: "prompt", description: `An agent is asked in text, pictures and files, and this prompt has a part "${part.type}"` });
      const put = placed(part);
      if (Result.isFailure(put)) return Result.fail(put.failure);
      said.push(`\n\n${put.success.told}\n\n`);
      if (put.success.file) files.push(put.success.file);
    }
    talk.push({ role: message.role, content: said.join("").trim() });
  }
  const last = talk.at(-1);
  if (last?.role !== "user") return Result.fail({ parameter: "prompt", description: "The prompt has to end with what the user asks" });
  return Result.succeed({
    question: [...system, last.content, ...(responseFormat.type === "json" ? [askedToFit(responseFormat.schema)] : [])].join("\n\n"),
    history: talk.slice(0, -1),
    files,
  });
};

/** Put the files of a prompt into the folder that the agent works in. Needs a `FileSystem` only when there are any. */
export const putFiles = (folder: string, files: ReadonlyArray<AskedFile>): Effect.Effect<void, Unaskable> =>
  Effect.gen(function* () {
    if (files.length === 0) return;
    const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
    if (Option.isNone(fileSystem)) {
      return yield* Effect.fail({ parameter: "prompt", description: "The prompt has a file, and there is no FileSystem to put it in the agent's folder with. Provide one, such as NodeFileSystem.layer" });
    }
    const { makeDirectory, writeFile } = fileSystem.value;
    yield* Effect.mapError(
      Effect.andThen(
        makeDirectory(`${folder}/attached`, { recursive: true }),
        Effect.forEach(files, ({ path, bytes }) => writeFile(`${folder}/${path}`, bytes), { discard: true }),
      ),
      ({ message }) => ({ parameter: "prompt", description: `A file of the prompt could not be put in the agent's folder: ${message}` }),
    );
  });

/** Every agent takes such a name, also with its own prefix before it. */
export const isToolName = Schema.is(Schema.String.pipe(Schema.check(Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/))));

/** The JSON Schema of a tool's input, as an object for an agent. Undefined when the schema is not an object. */
export const toolInputSchemaOf = (tool: Tool.Any): Schema.JsonObject | undefined => {
  const root = Option.getOrUndefined(decodeObject(Tool.getJsonSchema(tool)));
  if (root === undefined) return undefined;
  if (root["not"] !== undefined) return { type: "object", properties: {} };
  return root["type"] === "object" ? root : undefined;
};

/** What went wrong in a tool call, in plain words for the agent. */
const causeMessage = <E>(cause: Cause.Cause<E>): string => {
  const reason = cause.reasons.find((each) => !Cause.isInterruptReason(each));
  if (reason === undefined) return "The tool call was interrupted";
  const value = Cause.isFailReason(reason) ? reason.error : Cause.isDieReason(reason) ? reason.defect : undefined;
  if (typeof value === "string") return value;
  if (value instanceof Error && value.message.length > 0) return value.message;
  if (Predicate.hasProperty(value, "message") && typeof value.message === "string" && value.message.length > 0) return value.message;
  const pretty = Cause.prettyErrors(Cause.fromReasons([reason]))[0];
  return pretty?.message || pretty?.name || JSON.stringify(value ?? "The tool call failed");
};

/** Check that every tool has a valid name, an object input schema, and no duplicates among `tools` or `existing`. */
export const checkTurnTools = (
  tools: ReadonlyArray<Tool.Any>,
  existing: ReadonlyArray<Pick<TurnTool, "name">> = [],
): Result.Result<ReadonlyArray<{ readonly tool: Tool.Any; readonly inputSchema: Schema.JsonObject }>, Unaskable> => {
  const seen = new Set(existing.map(({ name }) => name));
  const checked: Array<{ readonly tool: Tool.Any; readonly inputSchema: Schema.JsonObject }> = [];
  for (const tool of tools) {
    const name = typeof tool.name === "string" ? tool.name : "";
    if (!isToolName(name)) {
      return Result.fail({
        parameter: "toolkit",
        description: `A tool cannot be named "${name}": use at most 40 letters, digits and "_", with a letter first`,
      });
    }
    if (seen.has(name)) {
      return Result.fail({ parameter: "toolkit", description: `The agent is given two tools named "${name}"` });
    }
    const inputSchema = toolInputSchemaOf(tool);
    if (inputSchema === undefined) {
      return Result.fail({
        parameter: "toolkit",
        description: `The input of the tool "${name}" must be an object with fields, such as Schema.Struct({ ... })`,
      });
    }
    seen.add(name);
    checked.push({ tool, inputSchema });
  }
  return Result.succeed(checked);
};

/** Convert a resolved toolkit into `TurnTool`s using the captured `context` (without leaking `Tool.Any` services into `R`). */
const turnToolsFromContext = <Tools extends Record<string, Tool.Any>>(
  toolkit: Toolkit.WithHandler<Tools>,
  context: Context.Context<Tool.HandlerServices<Tools[keyof Tools]>>,
): ReadonlyArray<TurnTool> => {
  const lent: Array<TurnTool> = [];
  for (const name in toolkit.tools) {
    const tool = toolkit.tools[name];
    if (tool === undefined) continue;
    lent.push({
      name,
      description: Tool.getDescription(tool) ?? name,
      inputSchema: toolInputSchemaOf(tool) ?? { type: "object", properties: {} },
      call: (input) =>
        Effect.scoped(
          toolkit.handle(name, input).pipe(
            Stream.unwrap,
            // A handler may say how far it is before it is done. The agent is told the end.
            Stream.runLast,
          ),
        ).pipe(
          Effect.map(
            Option.match({
              onNone: () => ({ text: `The tool "${name}" gave nothing back`, isError: true }),
              onSome: ({ encodedResult, isFailure }) => ({
                text: typeof encodedResult === "string" ? encodedResult : JSON.stringify(encodedResult ?? null),
                isError: isFailure,
              }),
            }),
          ),
          Effect.catchCause((cause) => Effect.succeed({ text: causeMessage(cause), isError: true })),
          Effect.provide(context),
        ),
    });
  }
  return lent;
};

/**
 * The tools of a toolkit of effect/ai, for an agent to call within its turn: `tools: yield* turnToolsOf(yield* MyToolkit)`.
 * effect/ai itself runs a tool between two requests, and an agent's turn has no such pause. What a tool
 * needs is taken from where this is made, and every call runs in its own Scope so failures and defects
 * are reported back to the agent instead of aborting the turn.
 */
export const turnToolsOf = <Tools extends Record<string, Tool.Any>>(
  toolkit: Toolkit.WithHandler<Tools>,
): Effect.Effect<ReadonlyArray<TurnTool>, never, Tool.HandlerServices<Tools[keyof Tools]>> =>
  Effect.map(Effect.context<Tool.HandlerServices<Tools[keyof Tools]>>(), (context) => turnToolsFromContext(toolkit, context));

/**
 * Resolve the tools of a `LanguageModel` request from the current Effect context (`Effect.provide(yield* toolkit.toHandlers(...))`
 * or a workflow-level `toolkit.toLayer(...)`) into `TurnTool`s that an agent can call within its turn.
 * Respects `toolChoice` (`"none"`, `{ tool }`, `{ oneOf }`).
 */
export const contextTurnTools = (
  tools: ReadonlyArray<Tool.Any>,
  toolChoice: LanguageModel.ToolChoice<string>,
  existing: ReadonlyArray<TurnTool> = [],
): Effect.Effect<ReadonlyArray<TurnTool>, Unaskable> =>
  Effect.gen(function* () {
    if (tools.length === 0 || toolChoice === "none") return existing;
    const selected =
      typeof toolChoice === "object" && "tool" in toolChoice
        ? tools.filter((tool) => tool.name === toolChoice.tool)
        : tools;
    if (typeof toolChoice === "object" && "tool" in toolChoice && selected.length === 0) {
      return yield* Effect.fail({
        parameter: "toolChoice",
        description: `Tool "${toolChoice.tool}" is not in the toolkit`,
      });
    }
    yield* Effect.fromResult(checkTurnTools(selected, existing));
    const context = yield* Effect.context<never>();
    const missing = selected.filter((tool) => !context.mapUnsafe.has(tool.id));
    if (missing.length > 0) {
      const names = missing.map((tool) => (typeof tool.name === "string" ? tool.name : "")).join(", ");
      return yield* Effect.fail({
        parameter: "toolkit",
        description: `An agent calls its tools itself, within its turn, so handlers for "${names}" must be provided in the Effect context (\`toolkit.toHandlers(...)\` / \`toolkit.toLayer(...)\`) or lent with the turn (\`tools: yield* turnToolsOf(toolkit)\`)`,
      });
    }
    const kit = Toolkit.make(...selected);
    const resolved = yield* Effect.provideContext(kit, Context.makeUnsafe<Tool.HandlersFor<Toolkit.Tools<typeof kit>>>(context.mapUnsafe));
    const lent = turnToolsFromContext(resolved, Context.makeUnsafe(context.mapUnsafe));
    return [...existing, ...lent];
  });

/** The turn that a request of effect/ai asks for. Tools from `toolkit` are resolved from the Effect context and merged with `turn.tools`. */
const turnOf = (provider: AgentProvider, turn: ModelTurn, method: Method, options: LanguageModel.ProviderOptions) =>
  Effect.gen(function* () {
    const refused = (unaskable: Unaskable) => AiError.make({ module: provider.info.displayName, method, reason: new AiError.InvalidRequestError(unaskable) });
    const { question, history, files } = yield* Effect.mapError(Effect.fromResult(askedOf(options)), refused);
    const tools = yield* Effect.mapError(contextTurnTools(options.tools, options.toolChoice, turn.tools ?? []), refused);
    yield* Effect.mapError(putFiles(turn.workspacePath, files), refused);
    const { responseFormat } = options;
    const ids = yield* IdGenerator.IdGenerator;
    return {
      ...turn,
      ...(tools.length > 0 ? { tools } : {}),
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
        // effect/ai reads an object from the whole text, and an agent often says a word or footnote before it.
        const text = options.responseFormat.type === "json" ? jsonFitting(result.text, options.responseFormat.schema) : result.text;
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
