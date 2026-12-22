/** Codex: `codex app-server`, over the protocol its own apps use. */
import { join } from "node:path";
import {
  type AgentProvider,
  chosenModel,
  imagesRefused,
  makeTurnLog,
  modelsPerInstance,
  type ProviderInstance,
  type ProviderModel,
  reasonOf,
  settingsFor,
  type SignInStatus,
  type TurnFailure,
  turnFailure,
  type TurnLog,
  type TurnRequest,
  type TurnResult,
  type TurnSettings,
} from "@tx-agent-kit/provider-core";
import { configuredKey, isInstalled, modelsFolder, programSignIn, readAuthFile, statusFromFile, type ToolServer, withTools } from "@tx-agent-kit/provider-core/node";
import { Deferred, Effect, type Option, type Schema } from "effect";
import type { Connection, ParamsOf } from "./connection";
import { failureFrom, makeTurnReader, type TurnEnd, type TurnReader } from "./events";
import { codexInfo } from "./info";
import { EFFORT, readModels, SERVICE_TIER } from "./models";
import { BIN, GOODBYE, HOME_VARIABLE, withCodex } from "./program";
import { decodeOpened, decodeTurnStarted } from "./protocol";

const { displayName } = codexInfo;

/** Getting ready takes seconds. The turn's own time is for the prompt. */
const SETUP_TIMEOUT = "60 seconds";
const LISTING_TIMEOUT = "20 seconds";

type Opening = ParamsOf<"thread/start"> & ParamsOf<"thread/resume"> & ParamsOf<"thread/fork">;
/** What holds in every conversation, new or opened again, whatever it or a file of settings said before. */
const SAFEGUARDS: Pick<Opening, "sandbox" | "approvalPolicy"> = { sandbox: "read-only", approvalPolicy: "never" };

const inTime = <A>(work: Effect.Effect<A, TurnFailure>, duration: typeof SETUP_TIMEOUT | typeof LISTING_TIMEOUT): Effect.Effect<A, TurnFailure> =>
  Effect.timeoutOrElse(work, { duration, orElse: () => Effect.fail(turnFailure("crashed", `${displayName} did not answer while it was starting`)) });

/** Codex's answer to a request; an error, or an answer it should not have, fails the turn. */
const ask = <M extends Parameters<Connection["request"]>[0]>(link: Connection, method: M, params: ParamsOf<M>): Effect.Effect<Schema.Json, TurnFailure> =>
  link.request(method, params).pipe(
    Effect.catchTag("Refusal", ({ message }) => Effect.fail(turnFailure(reasonOf(message) ?? "failed", `${displayName} refused ${method}: ${message}`))),
  );
const readable = <A>(asked: string, answer: Option.Option<A>): Effect.Effect<A, TurnFailure> =>
  Effect.mapError(Effect.fromOption(answer), () => turnFailure("failed", `${displayName} answered ${asked} with something that cannot be read`));

/** The start of every connection, with the operator's key when there is one. */
const greet = (link: Connection, { setup }: ProviderInstance): Effect.Effect<void, TurnFailure> =>
  Effect.gen(function* () {
    yield* ask(link, "initialize", { clientInfo: { name: "factorify", title: "Factorify", version: "1.0.0" }, capabilities: null });
    link.notify({ method: "initialized" });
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

const runTurn = (request: TurnRequest, settings: TurnSettings, tools: ToolServer | undefined): Effect.Effect<TurnResult, TurnFailure> =>
  Effect.gen(function* () {
    const log = makeTurnLog(request.onOutput);
    const ended = yield* Deferred.make<TurnEnd, TurnFailure>();
    const reader: TurnReader = makeTurnReader(request.turnId, { onOutput: log.add, onEnd: (end) => Deferred.doneUnsafe(ended, Effect.succeed(end)) });
    return yield* withCodex(
      request,
      { cwd: () => request.workspacePath, log, tools, onNotice: reader.receive, onLost: (failure) => Deferred.doneUnsafe(ended, Effect.fail(failure)) },
      (link) =>
        Effect.gen(function* () {
          const turn = yield* inTime(begin(link, request, settings, log), SETUP_TIMEOUT);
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

const listModels = (instance: ProviderInstance): Effect.Effect<ReadonlyArray<ProviderModel>, TurnFailure> =>
  withCodex(instance, { cwd: () => modelsFolder(instance.host), log: makeTurnLog(() => undefined), onNotice: () => undefined, onLost: () => undefined }, (link) =>
    inTime(
      Effect.gen(function* () {
        yield* greet(link, instance);
        return yield* readable("model/list", readModels(yield* ask(link, "model/list", {})));
      }),
      LISTING_TIMEOUT,
    ),
  );

const chosenCodexModel = (model: string): string | undefined => chosenModel(model, /^codex:/, "gpt-5.4-codex");

/** What `auth.json` holds for a sign-in with an account. */
const ACCOUNT = ["tokens", "personal_access_token", "agent_identity"];

const models = modelsPerInstance(listModels);

export const codexProvider: AgentProvider = {
  info: codexInfo,
  capabilities: { resume: true, fork: true, images: false, models: true, tools: true },
  models,
  missingSetup: () => undefined,
  isPresent: ({ setup, host }) => Effect.sync(() => isInstalled(setup.binaryPath || BIN, host.env)),
  // No fallbackOptions: which levels there are depends on the model.
  runTurn: (request) =>
    Effect.gen(function* () {
      const refused = imagesRefused(displayName, request.images);
      if (refused) return yield* refused;
      const settings = yield* settingsFor({ displayName, models: models(request) }, chosenCodexModel(request.model), request);
      return yield* withTools(displayName, request.tools, (tools) => runTurn(request, settings, tools));
    }),
  signIn: programSignIn(BIN, HOME_VARIABLE, {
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
  }),
};
