/**
 * Agents that speak the Agent Client Protocol: one program is started per turn, asked to open or
 * reopen a conversation, given the prompt, and ended once it has answered. A new agent of this kind
 * needs only the facts in AcpAgent.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AgentProvider,
  checkSettings,
  makeTurnLog,
  modelsPerInstance,
  type ProviderInfo,
  type ProviderInstance,
  type ProviderModel,
  toolsRefused,
  type TurnFailure,
  turnFailure,
  type TurnImage,
  type TurnLog,
  type TurnRequest,
  type TurnResult,
  wantsSettings,
} from "@tx-agent-kit/provider-core";
import {
  agentEnvironment,
  configuredKey,
  crashOf,
  isInstalled,
  type IsolatedHome,
  type ProcessEnd,
  type ProgramSignIn,
  programSignIn,
  runProcess,
  type ToolServer,
  withTools,
} from "@tx-agent-kit/provider-core/node";
import { Clock, Effect, Fiber, Option, type Schema } from "effect";
import { type Connection, makeConnection, noAnswer } from "./connection";
import { optionFor, type PermissionPolicy, readWorkspaceOnly } from "./permissions";
import { sessionsOf } from "./session";
import { choicesOf, descriptorsOf, modelOption } from "./settings";
import { makeUpdateReader, type UpdateReader } from "./updates";
import { decodePermission, decodePromptEnd } from "./wire";

export { type PermissionAsk, type PermissionPolicy, readWorkspaceOnly } from "./permissions";

export interface AcpAgent {
  readonly info: ProviderInfo;
  readonly bin: string;
  /** What starts it as an Agent Client Protocol server. */
  readonly args: ReadonlyArray<string>;
  readonly images: boolean;
  /**
   * Whether it can be lent tools. The protocol has a way to, but a request for permission names a tool only
   * in words for a person, so an agent that asks before each call cannot be allowed ours and nothing more.
   * One that can connects to them by its own settings, which allow them: see `isolateHome`.
   */
  readonly tools: boolean;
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

/** Getting ready takes seconds. The turn's own time is for the prompt. */
const SETUP_TIMEOUT = "60 seconds";
/** Reading every model's settings takes a request each, and a turn may be waiting for them. */
const LISTING_TIME_MS = 30_000;
const MAX_MODELS = 60;
/** For an agent to stop by itself, and save its conversation, before its program is ended. */
const GOODBYE = "2 seconds";

/** Why a turn that ended without an answer in full did. */
const stoppedShort = (stopReason: string, log: TurnLog): TurnFailure | undefined => {
  const said = log.answer() || undefined;
  if (stopReason === "end_turn") return undefined;
  if (stopReason === "refusal") return turnFailure("refused", said ?? "The model refused to carry on", { ...log.facts(), said });
  if (stopReason === "cancelled") return turnFailure("interrupted", "The agent stopped its turn", { ...log.facts(), said });
  return turnFailure("failed", `The agent stopped before it was done (${stopReason})`, { ...log.facts(), said });
};

const imageBlocks = (images: ReadonlyArray<TurnImage>): Effect.Effect<ReadonlyArray<Schema.JsonObject>, TurnFailure> =>
  Effect.try({
    try: () => images.map(({ path, mimeType }) => ({ type: "image", mimeType, data: readFileSync(path).toString("base64") })),
    catch: (err) => turnFailure("failed", `Could not read an image for the prompt: ${String(err)}`),
  });

/** Open the conversation, set it up and put the prompt to it. */
const converse = (agent: AcpAgent, request: TurnRequest, link: Connection, updates: UpdateReader, log: TurnLog): Effect.Effect<TurnResult, TurnFailure> => {
  const { displayName } = agent.info;
  const { ask, strange, greet, start, reopen, chooseModel, applySettings, applySafeguards } = sessionsOf(agent, link, log);

  const prepare = Effect.gen(function* () {
    const can = yield* greet;
    const images = request.images ?? [];
    if (images.length > 0 && !can.promptCapabilities?.image) return yield* turnFailure("failed", `${displayName} takes no images`);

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
    return { id: session.id, isNew: continued === undefined, prompt: [{ type: "text", text: request.prompt }, ...(yield* imageBlocks(images))] };
  }).pipe(Effect.timeoutOrElse({ duration: SETUP_TIMEOUT, orElse: () => Effect.fail(noAnswer(displayName, "while it was starting")) }));

  return Effect.gen(function* () {
    const { id, isNew, prompt } = yield* prepare;
    updates.begin({ id, isNew });
    log.add({ nativeSessionId: id, events: [] });
    const answering = yield* Effect.forkChild(ask("session/prompt", { sessionId: id, prompt }));
    const answered = yield* Fiber.join(answering).pipe(
      Effect.onInterrupt(() => {
        link.notify("session/cancel", { sessionId: id });
        return Fiber.await(answering).pipe(Effect.timeoutOption(GOODBYE));
      }),
    );
    const ended = decodePromptEnd(answered);
    if (Option.isNone(ended)) return yield* strange("session/prompt");
    const short = stoppedShort(ended.value.stopReason, log);
    if (short) return yield* short;
    const text = log.answer();
    return text ? { ...log.facts(), text } : yield* turnFailure("failed", `${displayName} ended without an answer`, log.facts());
  });
};

/** The agent's program with a connection to it, ended when `use` is. */
const withProgram = <A>(
  agent: AcpAgent,
  { setup, host }: ProviderInstance,
  place: { readonly cwd: () => string; readonly log: TurnLog; readonly tools?: ToolServer | undefined },
  listener: Parameters<typeof makeConnection>[0],
  use: (link: Connection, cwd: string) => Effect.Effect<A, TurnFailure>,
): Effect.Effect<A, TurnFailure> =>
  Effect.gen(function* () {
    const { info, keyVariable } = agent;
    const { isolated, cwd } = yield* Effect.try({
      try: () => ({ isolated: agent.isolateHome?.(host.home, host.isolatedHome, place.tools !== undefined), cwd: place.cwd() }),
      catch: (err) => turnFailure("failed", `Could not prepare ${info.displayName}'s folders: ${String(err)}`),
    });
    const env = agentEnvironment(
      { homeVariable: agent.homeVariable, apiKeyEnv: (key) => (keyVariable === undefined ? {} : { [keyVariable]: key }) },
      setup,
      host.env,
      isolated,
    );
    const process = { bin: setup.binaryPath || agent.bin, args: agent.args, env: place.tools ? place.tools.within(env) : env };
    const link = makeConnection(listener);
    const crashed = (end: ProcessEnd | null) => crashOf(info.displayName, process.bin, end, place.log);
    return yield* Effect.acquireUseRelease(
      Effect.forkChild(
        runProcess({ process, cwd, onStart: link.open, onStdout: link.receive }).pipe(
          Effect.tap((end) => Effect.sync(() => link.lost(crashed(end)))),
        ),
      ),
      (program) =>
        use(link, cwd).pipe(
          Effect.tap(() => {
            link.end();
            return Fiber.await(program).pipe(Effect.timeoutOption(GOODBYE));
          }),
        ),
      (program) => Fiber.interrupt(program),
    );
  });

const answerTurn = (agent: AcpAgent, request: TurnRequest, tools: ToolServer | undefined): Effect.Effect<TurnResult, TurnFailure> =>
  Effect.suspend(() => {
    const { workspacePath } = request;
    const { permissions = readWorkspaceOnly } = agent;
    const log = makeTurnLog(request.onOutput);
    const updates = makeUpdateReader(request.turnId);
    return withProgram(
      agent,
      request,
      { cwd: () => workspacePath, log, tools },
      {
        onNotice: (method, params) => {
          const output = method === "session/update" ? updates.read(params) : undefined;
          if (output) log.add(output);
        },
        onRequest: (method, params) => {
          if (method !== "session/request_permission" || params === undefined) return undefined;
          const asked = Option.getOrUndefined(decodePermission(params));
          if (asked === undefined) return { outcome: { outcome: "cancelled" } };
          const tool = { ...updates.toolCall(asked.toolCall.toolCallId), ...asked.toolCall };
          const allowed = permissions({ kind: tool.kind, paths: (tool.locations ?? []).map(({ path }) => path), workspacePath });
          const optionId = optionFor(allowed, asked.options);
          return { outcome: optionId === undefined ? { outcome: "cancelled" } : { outcome: "selected", optionId } };
        },
      },
      (link) => converse(agent, request, link, updates, log),
    );
  });

const runTurn = (agent: AcpAgent, request: TurnRequest): Effect.Effect<TurnResult, TurnFailure> => {
  const { displayName } = agent.info;
  return (agent.tools ? undefined : toolsRefused(displayName, request.tools)) ?? withTools(displayName, request.tools, (tools) => answerTurn(agent, request, tools));
};

/**
 * The models a new conversation offers. An agent tells a model's settings only once it is chosen, so
 * each is chosen in turn. Nothing is ever asked of a model.
 */
const listModels = (agent: AcpAgent, instance: ProviderInstance): Effect.Effect<ReadonlyArray<ProviderModel>, TurnFailure> =>
  Effect.suspend(() => {
    const log = makeTurnLog(() => undefined);
    // A folder of its own, where there is no project for the agent to read.
    const cwd = () => {
      const folder = join(instance.host.isolatedHome, "models");
      mkdirSync(folder, { recursive: true });
      return folder;
    };
    return withProgram(agent, instance, { cwd, log }, { onNotice: () => undefined, onRequest: () => undefined }, (link, folder) =>
      Effect.gen(function* () {
        const { greet, start, choose } = sessionsOf(agent, link, log);
        const opened = yield* greet.pipe(
          Effect.andThen(start(folder)),
          Effect.timeoutOrElse({ duration: SETUP_TIMEOUT, orElse: () => Effect.fail(noAnswer(agent.info.displayName, "while it was starting")) }),
        );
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
  isPresent: ({ setup, host }) => Effect.sync(() => isInstalled(setup.binaryPath || agent.bin, host.env)),
  models: modelsPerInstance((instance) => listModels(agent, instance)),
  info: agent.info,
  capabilities: { resume: true, fork: false, images: agent.images, models: true, tools: agent.tools },
  signIn: programSignIn(agent.bin, agent.homeVariable, agent.signIn),
  missingSetup: (setup) =>
    agent.keyVariable === undefined && configuredKey(setup) !== undefined
      ? `${agent.info.displayName} keeps its own keys: remove this one and run "${agent.signIn.command}" on the worker`
      : undefined,
  runTurn: (request) => runTurn(agent, request),
});
