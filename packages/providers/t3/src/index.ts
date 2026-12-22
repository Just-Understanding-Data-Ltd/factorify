/**
 * T3 Code (https://github.com/pingdotgg/t3code): the agents an operator has set up there, each turn as a
 * thread that can be watched in T3. Factorify talks to the T3 server of its own machine, over MCP, and
 * asks for each model as "<T3's provider instance>/<model>".
 */
import { type AgentProvider, chosenModel, imagesRefused, modelsPerInstance, type ProviderInstance, settingsFor, type SignInStatus, toolsRefused, turnFailure, type TurnRequest, wantsSettings } from "@tx-agent-kit/provider-core";
import { isInstalled } from "@tx-agent-kit/provider-core/node";
import { Effect } from "effect";
import { t3Info } from "./info";
import { type Mcp, openMcp } from "./mcp";
import { listModels, parseModel } from "./models";
import { asTurnFailure, findServer, isRunning, programOf, recordsOf, type T3Error, type T3Server } from "./server";
import { keptToken, signIn } from "./sign-in";
import { LONGEST_PROMPT, runThread } from "./turn";

const { displayName } = t3Info;

const isHere = (instance: ProviderInstance): boolean => isInstalled(programOf(instance), { ...instance.host.env });

/** Signs in when it has to, and once more when T3 has forgotten the sign-in it had. */
const openSignedIn = (server: T3Server): Effect.Effect<Mcp, T3Error> =>
  Effect.gen(function* () {
    const token = yield* signIn(server);
    return yield* openMcp(server, token).pipe(
      Effect.catchIf(({ kind }) => kind === "denied", () => Effect.flatMap(signIn(server, token), (fresh) => openMcp(server, fresh))),
    );
  });

const models = modelsPerInstance((instance) =>
  Effect.gen(function* () {
    // Asking what there is must not sign in. A failure, unlike an empty list, leaves what was known before.
    const token = yield* keptToken(recordsOf(instance));
    if (token === undefined) return yield* turnFailure("signed_out", "T3 Code's models are known once Factorify has signed in to it, which its first turn does");
    const mcp = yield* Effect.flatMap(findServer(instance), (server) => openMcp(server, token)).pipe(Effect.mapError(asTurnFailure));
    return yield* listModels(mcp).pipe(Effect.mapError(asTurnFailure), Effect.ensuring(mcp.close));
  }),
);

/** T3 names a few models of each instance, and any other when it is searched for. */
const findModels = (mcp: Mcp, model: string) =>
  Effect.gen(function* () {
    const found = yield* listModels(mcp, parseModel(model)?.model ?? model);
    return found.some(({ id }) => id === model) ? found : yield* listModels(mcp);
  }).pipe(Effect.mapError(asTurnFailure));

const runTurn = (request: TurnRequest) =>
  Effect.gen(function* () {
    const refused = imagesRefused(displayName, request.images) ?? toolsRefused(displayName, request.tools);
    if (refused) return yield* refused;
    if (!isHere(request)) return yield* turnFailure("crashed", `${displayName}'s program "${programOf(request)}" is not on this machine`, { retryable: false });
    if (request.prompt.length > LONGEST_PROMPT) {
      return yield* turnFailure("failed", `The prompt has ${request.prompt.length} characters, and ${displayName} takes ${LONGEST_PROMPT} at most`);
    }
    const name = chosenModel(request.model, /^t3\//);
    const model = name === undefined ? undefined : parseModel(name);
    if (name !== undefined && model === undefined) {
      return yield* turnFailure("unsupported", `"${name}" does not say which of ${displayName}'s provider instances has the model. Name it like "codex/<model>"`);
    }
    if (name === undefined && wantsSettings(request)) {
      return yield* turnFailure("unsupported", `${displayName} does not say which model it uses by default: name one to choose its settings`);
    }
    const server = yield* Effect.mapError(findServer(request), asTurnFailure);
    const mcp = yield* Effect.mapError(openSignedIn(server), asTurnFailure);
    return yield* settingsFor({ displayName, models: findModels(mcp, name ?? "") }, name, request).pipe(
      Effect.flatMap((settings) => runThread(mcp, server.records, request, model, settings)),
      Effect.ensuring(mcp.close),
    );
  });

export const t3Provider: AgentProvider = {
  info: t3Info,
  capabilities: { resume: true, fork: false, images: false, models: true, tools: false },
  signIn: {
    // Its first turn signs in by itself, so there is no login to start.
    hosts: [],
    command: "t3",
    status: (host) =>
      Effect.map(keptToken(recordsOf({ setup: {}, host })), (token): SignInStatus => {
        if (token !== undefined) return { oauthStatus: "authenticated", oauthAccount: null };
        return isHere({ setup: {}, host })
          ? { oauthStatus: "unknown", oauthAccount: "signs in by itself on its first turn, while T3 Code runs" }
          : { oauthStatus: "unauthenticated", oauthAccount: null };
      }),
  },
  missingSetup: ({ apiKey, baseUrl }) => {
    if (apiKey?.trim()) return "T3 Code pays with the sign-ins it has itself, and takes no API key";
    // A pairing code for this machine's T3 must never be sent to another host.
    return baseUrl?.trim() ? "Factorify uses the T3 Code of the machine its worker runs on. Remove the base URL, and name another one's folder as the home path" : undefined;
  },
  isPresent: (instance) => Effect.sync(() => isHere(instance) && isRunning(instance)),
  models,
  runTurn,
};
