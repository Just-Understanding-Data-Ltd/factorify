/**
 * Agents that speak the Agent Client Protocol: one program is started per turn, asked to open or
 * reopen a conversation, given the prompt, and ended once it has answered. A new agent of this kind
 * needs only the facts in AcpAgent.
 */
import {
  type AgentProvider,
  checkSettings,
  lendByMessage,
  makeTurnLog,
  modelsPerInstance,
  type ProviderInfo,
  type ProviderInstance,
  type ProviderModel,
  type TurnFailure,
  turnFailure,
  type TurnLog,
  type TurnRequest,
  type TurnResult,
  wantsSettings,
} from "@factorify/provider-core";
import {
  agentEnvironment,
  configuredKey,
  GOODBYE,
  gettingReady,
  isProgramHere,
  type IsolatedHome,
  modelsFolder,
  noOtherAddress,
  pastProxies,
  prepared,
  type ProgramSignIn,
  programSignIn,
  TOOL_SERVER,
  type ToolServer,
  withConnection,
  withTools,
} from "@factorify/provider-core/node";
import { Clock, Effect, Fiber, Option, type Schema } from "effect";
import { type Connection, type Listener, makeConnection } from "./connection";
import { optionFor, type PermissionPolicy, readWorkspaceOnly } from "./permissions";
import { sessionsOf } from "./session";
import { choicesOf, descriptorsOf, modelOption } from "./settings";
import { makeUpdateReader, type UpdateReader } from "./updates";
import { decodePermission, decodePromptEnd } from "./wire";

export { type PermissionAsk, type PermissionPolicy, readWorkspaceOnly } from "./permissions";

/** How an agent comes by the tools of its turn. */
export type ToolAccess =
  /** It connects to their server by settings of its own, which also allow them: see `isolateHome`. */
  | { readonly by: "settings" }
  /**
   * It is told of their server when its conversation opens, and asks for leave before each call. `asked` finds the tool
   * that a request is about in its `_meta`, where the agent's program says it. The title is no proof of anything: it is
   * words for a person, and those of a command can be the command itself.
   */
  | { readonly by: "session"; readonly asked: (meta: Schema.Json | undefined) => { readonly server: string; readonly tool: string } | undefined }
  /** It calls no tool of a server, or not in the mode it has to work in: it asks for each call in what it says. */
  | { readonly by: "messages" };

export interface AcpAgent {
  readonly info: ProviderInfo;
  readonly bin: string;
  /** What starts it as an Agent Client Protocol server. */
  readonly args: ReadonlyArray<string>;
  readonly tools: ToolAccess;
  readonly signIn: ProgramSignIn;
  /** The variable that points it at another settings folder. */
  readonly homeVariable: string | undefined;
  /** The variable it takes a key in; absent when it keeps keys to itself. */
  readonly keyVariable?: string;
  /** The way to sign in that it wants named before it opens a conversation, though its sign-in is stored. */
  readonly authMethodId?: string;
  /**
   * Session settings that keep it from acting without asking. A turn does not start unless each one
   * is offered and accepted: an agent that dropped its read-only mode must not run without it.
   */
  readonly safeguards: ReadonlyArray<{ readonly id: string; readonly value: string }>;
  readonly permissions?: PermissionPolicy;
  /** `hasTools` when the turn's tools are to be had at TOOLS_URL with TOOLS_TOKEN, both in the program's environment. */
  readonly isolateHome?: (realHome: string, isolatedHome: string, hasTools: boolean) => IsolatedHome;
}

/** Reading every model's settings takes a request each, and a turn may be waiting for them. */
const LISTING_TIME_MS = 30_000;
const MAX_MODELS = 60;

/** Why a turn that ended without an answer in full did. */
const stoppedShort = (stopReason: string, log: TurnLog): TurnFailure | undefined => {
  const said = log.answer() || undefined;
  if (stopReason === "end_turn") return undefined;
  if (stopReason === "refusal") return turnFailure("refused", said ?? "The model refused to carry on", { ...log.facts(), said });
  if (stopReason === "cancelled") return turnFailure("interrupted", "The agent stopped its turn", { ...log.facts(), said });
  return turnFailure("failed", `The agent stopped before it was done (${stopReason})`, { ...log.facts(), said });
};

/** Whether a request for leave is about a tool of the server that its conversation was told of. */
const isAboutLentTool = ({ tools }: AcpAgent, lent: ToolServer | undefined, meta: Schema.Json | undefined): boolean => {
  const asked = tools.by === "session" ? tools.asked(meta) : undefined;
  return lent !== undefined && asked?.server === TOOL_SERVER && lent.names.includes(asked.tool);
};

/** Open the conversation, set it up and put the prompt to it. */
const converse = (
  agent: AcpAgent,
  request: TurnRequest,
  { link, updates, log, lent }: { readonly link: Connection; readonly updates: UpdateReader; readonly log: TurnLog; readonly lent: ToolServer | undefined },
): Effect.Effect<TurnResult, TurnFailure> => {
  const { displayName } = agent.info;
  const { ask, understood, greet, start, reopen, chooseModel, applySettings, applySafeguards } = sessionsOf(agent, link, log, lent);

  const prepare = gettingReady(displayName, Effect.gen(function* () {
    const can = yield* greet;
    // The protocol's stable version has no fork, so a fork starts a new conversation.
    const continued = request.conversation?.fork ? undefined : request.conversation?.nativeSessionId;
    const method = can.sessionCapabilities?.resume ? "session/resume" : "session/load";
    if (continued !== undefined && method === "session/load" && !can.loadSession) {
      return yield* turnFailure("failed", `${displayName} cannot continue a conversation`);
    }
    const opened = yield* continued === undefined ? start(request.workspacePath) : reopen(method, continued, request.workspacePath);
    const session = yield* chooseModel(opened, request.model);
    // The session itself says what its model takes, which no list made earlier can say better.
    const settings = wantsSettings(request)
      ? yield* checkSettings(
          `${displayName}'s model "${String(modelOption(session.options)?.currentValue ?? "default")}"`,
          descriptorsOf(session.options, agent.safeguards),
          request,
        )
      : {};
    yield* applySafeguards(yield* applySettings(session, settings));
    return { id: session.id, isNew: continued === undefined };
  }));

  return Effect.gen(function* () {
    const { id, isNew } = yield* prepare;
    updates.begin({ id, isNew });
    log.add({ nativeSessionId: id, events: [] });
    const say = (prompt: string) =>
      Effect.gen(function* () {
        const answering = yield* Effect.forkChild(ask("session/prompt", { sessionId: id, prompt: [{ type: "text", text: prompt }] }));
        const answered = yield* Fiber.join(answering).pipe(
          Effect.onInterrupt(() => {
            link.notify("session/cancel", { sessionId: id });
            return Fiber.await(answering).pipe(Effect.timeoutOption(GOODBYE));
          }),
        );
        const { stopReason } = yield* understood("session/prompt", decodePromptEnd(answered));
        const short = stoppedShort(stopReason, log);
        return short ? yield* short : updates.takeAnswer();
      });
    const text = yield* agent.tools.by === "messages" ? lendByMessage(request, log, say) : say(request.prompt);
    return text ? { ...log.facts(), text } : yield* turnFailure("failed", `${displayName} ended without an answer`, log.facts());
  });
};

/** The agent's program with a connection to it, ended when `use` is. */
const withProgram = <A>(
  agent: AcpAgent,
  { setup, host }: ProviderInstance,
  place: { readonly cwd: () => string; readonly log: TurnLog; readonly tools?: ToolServer | undefined },
  listener: Listener,
  use: (link: Connection, cwd: string) => Effect.Effect<A, TurnFailure>,
): Effect.Effect<A, TurnFailure> =>
  Effect.gen(function* () {
    const { info, keyVariable } = agent;
    const { tools } = place;
    const { isolated, cwd } = yield* prepared(info.displayName, () => ({
      isolated: agent.isolateHome?.(host.home, host.isolatedHome, tools !== undefined),
      cwd: place.cwd(),
    }));
    const env = agentEnvironment(
      { homeVariable: agent.homeVariable, apiKeyEnv: (key) => (keyVariable === undefined ? {} : { [keyVariable]: key }) },
      setup,
      host.env,
      isolated,
    );
    const connected = tools === undefined ? env : agent.tools.by === "settings" ? tools.within(env) : pastProxies(env);
    const process = { bin: setup.binaryPath || agent.bin, args: agent.args, env: connected };
    const link = makeConnection(listener);
    return yield* withConnection({ displayName: info.displayName, process, cwd, log: place.log, link }, use(link, cwd));
  });

const answerTurn = (agent: AcpAgent, request: TurnRequest, tools: ToolServer | undefined): Effect.Effect<TurnResult, TurnFailure> =>
  Effect.suspend(() => {
    const { workspacePath } = request;
    const { permissions = readWorkspaceOnly } = agent;
    const lent = agent.tools.by === "session" ? tools : undefined;
    const log = makeTurnLog(request.onOutput);
    const updates = makeUpdateReader(request.turnId);
    return withProgram(
      agent,
      request,
      { cwd: () => workspacePath, log, tools },
      {
        onUpdate: (params) => {
          const output = updates.read(params);
          if (output) log.add(output);
        },
        onPermission: (params) => {
          const asked = Option.getOrUndefined(decodePermission(params));
          if (asked === undefined) return { outcome: { outcome: "cancelled" } };
          const tool = { ...updates.toolCall(asked.toolCall.toolCallId), ...asked.toolCall };
          const allowed =
            isAboutLentTool(agent, lent, asked._meta) ||
            permissions({ kind: tool.kind, paths: (tool.locations ?? []).map(({ path }) => path), workspacePath });
          const optionId = optionFor(allowed, asked.options);
          return { outcome: optionId === undefined ? { outcome: "cancelled" } : { outcome: "selected", optionId } };
        },
      },
      (link) => converse(agent, request, { link, updates, log, lent }),
    );
  });

const runTurn = (agent: AcpAgent, request: TurnRequest): Effect.Effect<TurnResult, TurnFailure> =>
  agent.tools.by === "messages"
    ? answerTurn(agent, request, undefined)
    : withTools(agent.info.displayName, request.tools, (tools) => answerTurn(agent, request, tools));

/**
 * The models a new conversation offers. An agent tells a model's settings only once it is chosen, so
 * each is chosen in turn. Nothing is ever asked of a model.
 */
const listModels = (agent: AcpAgent, instance: ProviderInstance): Effect.Effect<ReadonlyArray<ProviderModel>, TurnFailure> =>
  Effect.suspend(() => {
    const log = makeTurnLog(() => undefined);
    return withProgram(agent, instance, { cwd: () => modelsFolder(instance.host), log }, {}, (link, folder) =>
      Effect.gen(function* () {
        const { greet, start, choose } = sessionsOf(agent, link, log);
        const opened = yield* gettingReady(agent.info.displayName, Effect.andThen(greet, start(folder)));
        const option = modelOption(opened.options);
        if (option === undefined) return [];
        const original = option.currentValue;
        const until = (yield* Clock.currentTimeMillis) + LISTING_TIME_MS;
        const settingsOf = (model: string) =>
          choose(opened, option.id, model).pipe(
            Effect.map(({ options }) => descriptorsOf(options, agent.safeguards)),
            Effect.timeoutOption("10 seconds"),
            Effect.map(Option.getOrUndefined),
            // One model that cannot be chosen does not hide the rest.
            Effect.orElseSucceed(() => undefined),
          );
        const models: Array<ProviderModel> = [];
        for (const { value, name } of choicesOf(option)) {
          const inTime = models.length < MAX_MODELS && (yield* Clock.currentTimeMillis) < until;
          const options = inTime ? yield* settingsOf(value) : undefined;
          models.push({ id: value, label: name ?? value, ...(value === original ? { isDefault: true } : {}), ...(options ? { options } : {}) });
        }
        // Some agents remember the last choice for the next conversation.
        if (typeof original === "string") {
          yield* choose(opened, option.id, original).pipe(Effect.timeoutOption("10 seconds"), Effect.ignore);
        }
        return models;
      }),
    );
  });

export const acpProvider = (agent: AcpAgent): AgentProvider => ({
  isPresent: isProgramHere(agent.bin),
  models: modelsPerInstance((instance) => listModels(agent, instance)),
  info: agent.info,
  capabilities: { resume: true, fork: false, tools: true },
  signIn: programSignIn(agent.bin, agent.homeVariable, agent.signIn),
  missingSetup: (setup) =>
    agent.keyVariable === undefined && configuredKey(setup) !== undefined
      ? `${agent.info.displayName} keeps its own keys: remove this one and run "${agent.signIn.command}" on the worker`
      : noOtherAddress(agent.info.displayName, setup),
  runTurn: (request) => runTurn(agent, request),
});
