/** Codex: `codex app-server`, over the protocol its own apps use. */
import { join } from "node:path";
import {
  chosenModel,
  makeTurnLog,
  type ProviderInstance,
  type ProviderLimit,
  type ProviderModel,
  reasonOf,
  type SignInStatus,
  type TurnFailure,
  turnFailure,
  type TurnLog,
  type TurnRequest,
  type TurnResult,
  type TurnSettings,
} from "@factorify/provider-core";
import { configuredKey, GOODBYE, gettingReady, modelsFolder, programProvider, readAuthFile, statusFromFile, type ToolServer } from "@factorify/provider-core/node";
import { Deferred, Effect, type Option, type Schema } from "effect";
import type { Connection, Method, ParamsOf } from "./connection";
import { failureFrom, makeTurnReader, type TurnEnd, type TurnReader } from "./events";
import { codexInfo } from "./info";
import { readLimits } from "./limits";
import { EFFORT, readModels, SERVICE_TIER } from "./models";
import { BIN, HOME_VARIABLE, withCodex } from "./program";
import { decodeOpened, decodeTurnStarted } from "./protocol";

const { displayName } = codexInfo;

const QUESTION_TIMEOUT = "20 seconds";

type Opening = ParamsOf<"thread/start"> & ParamsOf<"thread/resume"> & ParamsOf<"thread/fork">;
/** What holds in every conversation, new or opened again, whatever it or a file of settings said before. */
const SAFEGUARDS: Pick<Opening, "sandbox" | "approvalPolicy"> = { sandbox: "read-only", approvalPolicy: "never" };

/** Codex's answer to a request; an error, or an answer it should not have, fails the turn. */
const ask = <M extends Method>(link: Connection, method: M, params: ParamsOf<M>): Effect.Effect<Schema.Json, TurnFailure> =>
  link.request(method, params).pipe(
    Effect.catchTag("AgentRefusal", ({ message }) => Effect.fail(turnFailure(reasonOf(message) ?? "failed", `${displayName} refused ${method}: ${message}`))),
  );
const readable = <A>(asked: string, answer: Option.Option<A>): Effect.Effect<A, TurnFailure> =>
  Effect.mapError(Effect.fromOption(answer), () => turnFailure("failed", `${displayName} answered ${asked} with something that cannot be read`));

/** The start of every connection, with the operator's key when there is one. */
const greet = (link: Connection, { setup }: ProviderInstance): Effect.Effect<void, TurnFailure> =>
  Effect.gen(function* () {
    yield* ask(link, "initialize", { clientInfo: { name: "factorify", title: "Factorify", version: "1.0.0" }, capabilities: null });
    link.notify("initialized", undefined);
    const apiKey = configuredKey(setup);
    if (apiKey !== undefined) yield* ask(link, "account/login/start", { type: "apiKey", apiKey });
  });

const textSetting = (settings: TurnSettings, id: string): string | undefined => (typeof settings[id] === "string" ? settings[id] : undefined);

/** Open the conversation and put the prompt to it. */
const begin = (link: Connection, request: TurnRequest, settings: TurnSettings, log: TurnLog) =>
  Effect.gen(function* () {
    yield* greet(link, request);
    const { conversation, workspacePath: cwd, prompt } = request;
    const model = chosenCodexModel(request.model);
    const opening: Pick<Opening, "cwd" | "model"> = { cwd, ...(model === undefined ? {} : { model }), ...SAFEGUARDS };
    // What was said before is Codex's to know: none of it is of this turn.
    const again = (threadId: string): Pick<Opening, "threadId" | "excludeTurns"> => ({ threadId, excludeTurns: true });
    const opened = yield* conversation === undefined
      ? ask(link, "thread/start", opening)
      : ask(link, conversation.fork ? "thread/fork" : "thread/resume", { ...again(conversation.nativeSessionId), ...opening });
    const { thread, sandbox, approvalPolicy } = yield* readable("the opening of a conversation", decodeOpened(opened));
    // A policy of the machine's owner can change what was asked for.
    if (sandbox.type !== "readOnly" || approvalPolicy !== SAFEGUARDS.approvalPolicy) {
      return yield* turnFailure("failed", `${displayName} did not open the conversation read-only, so its turn was not started`);
    }
    log.add({ nativeSessionId: thread.id, events: [] });
    const effort = textSetting(settings, EFFORT);
    const serviceTier = textSetting(settings, SERVICE_TIER);
    const chosen: Pick<ParamsOf<"turn/start">, "effort" | "serviceTier"> = { ...(effort === undefined ? {} : { effort }), ...(serviceTier === undefined ? {} : { serviceTier }) };
    const started = yield* ask(link, "turn/start", { threadId: thread.id, input: [{ type: "text", text: prompt, text_elements: [] }], ...chosen });
    const { turn } = yield* readable("turn/start", decodeTurnStarted(started));
    return { threadId: thread.id, turnId: turn.id };
  });

const outcomeOf = ({ status, error }: TurnEnd, log: TurnLog): TurnResult | TurnFailure => {
  const text = log.answer();
  if (status === "completed") return text ? { ...log.facts(), text } : turnFailure("failed", `${displayName} ended without an answer`);
  const failure = error ? failureFrom(error) : turnFailure(status === "interrupted" ? "interrupted" : "failed", `${displayName}'s turn ended early (${status})`);
  return turnFailure(failure.reason, failure.message, { said: text || failure.message });
};

const converse = (request: TurnRequest, settings: TurnSettings, tools: ToolServer | undefined): Effect.Effect<TurnResult, TurnFailure> =>
  Effect.gen(function* () {
    const log = makeTurnLog(request.onOutput);
    const ended = yield* Deferred.make<TurnEnd, TurnFailure>();
    const reader: TurnReader = makeTurnReader(request.turnId, { onOutput: log.add, onEnd: (end) => Deferred.doneUnsafe(ended, Effect.succeed(end)) });
    return yield* withCodex(
      request,
      { cwd: () => request.workspacePath, log, tools, onNotice: reader.receive, onLost: (failure) => Deferred.doneUnsafe(ended, Effect.fail(failure)) },
      (link) =>
        Effect.gen(function* () {
          const turn = yield* gettingReady(displayName, begin(link, request, settings, log));
          reader.begin(turn.threadId, turn.turnId);
          const end = yield* Deferred.await(ended).pipe(
            // It ends the commands it runs, which may not be in its own process group.
            Effect.onInterrupt(() => link.request("turn/interrupt", turn).pipe(Effect.timeoutOption(GOODBYE), Effect.ignore)),
          );
          const outcome = outcomeOf(end, log);
          return "text" in outcome ? outcome : yield* outcome;
        }),
    ).pipe(
      // Whatever went wrong, the conversation it went wrong in is known by then.
      Effect.mapError(({ reason, message, retryable, said, exitCode }) => turnFailure(reason, message, { ...log.facts(), retryable, said, exitCode })),
    );
  });

/** Ask Codex about itself, without a conversation. */
const askAlone = <M extends Method, A>(instance: ProviderInstance, method: M, params: ParamsOf<M>, read: (answer: Schema.Json) => Option.Option<A>): Effect.Effect<A, TurnFailure> =>
  withCodex(instance, { cwd: () => modelsFolder(instance.host), log: makeTurnLog(() => undefined) }, (link) =>
    gettingReady(
      displayName,
      Effect.gen(function* () {
        yield* greet(link, instance);
        return yield* readable(method, read(yield* ask(link, method, params)));
      }),
      QUESTION_TIMEOUT,
    ),
  );

const listModels = (instance: ProviderInstance): Effect.Effect<ReadonlyArray<ProviderModel>, TurnFailure> => askAlone(instance, "model/list", {}, readModels);

/** Without parameters, which an older Codex refuses here. */
const limits = (instance: ProviderInstance): Effect.Effect<ReadonlyArray<ProviderLimit>, TurnFailure> =>
  askAlone(instance, "account/rateLimits/read", undefined, readLimits);

const chosenCodexModel = (model: string): string | undefined => chosenModel(model, /^codex:/, "gpt-5.4-codex");

/** What `auth.json` holds for a sign-in with an account. */
const ACCOUNT = ["tokens", "personal_access_token", "agent_identity"];

export const codexProvider = programProvider({
  info: codexInfo,
  capabilities: { resume: true, fork: true, tools: true },
  bin: BIN,
  homeVariable: HOME_VARIABLE,
  chosenModel: chosenCodexModel,
  listModels,
  limits,
  // No fallbackOptions: which levels there are depends on the model.
  converse,
  signIn: {
    loginArgs: ["login", "--device-auth"],
    hosts: ["auth.openai.com", "chatgpt.com", "openai.com"],
    command: "codex login",
    status: ({ home }) =>
      statusFromFile(join(home, ".codex", "auth.json"), (text): SignInStatus => {
        const auth = readAuthFile(text) ?? {};
        if (ACCOUNT.some((name) => auth[name])) return { oauthStatus: "authenticated", oauthAccount: "ChatGPT OAuth" };
        return auth["OPENAI_API_KEY"]
          ? { oauthStatus: "authenticated", oauthAccount: "An API key, which is billed" }
          : { oauthStatus: "unauthenticated", oauthAccount: null };
      }),
  },
});
