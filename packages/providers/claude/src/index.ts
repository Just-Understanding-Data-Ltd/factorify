/** Claude Code, through its vendor's Agent SDK and the program that is installed on this machine. */
import type { McpHttpServerConfig, ModelInfo, Options } from "@anthropic-ai/claude-agent-sdk";
import {
  type AgentProvider,
  chosenModel,
  imagesRefused,
  makeTurnLog,
  modelsPerInstance,
  type ProviderInstance,
  type ProviderModel,
  reasoningOption,
  settingsFor,
  type SignInStatus,
  TurnFailure,
  turnFailure,
  type TurnRequest,
  type TurnResult,
  type TurnSettings,
} from "@tx-agent-kit/provider-core";
import {
  agentEnvironment,
  isInstalled,
  modelsFolder,
  prepared,
  programSignIn,
  TOOL_PATIENCE_SEC,
  TOOL_SERVER,
  type ToolServer,
  TOOLS_TOKEN,
  TOOLS_URL,
  turnOutcome,
  withTools,
} from "@tx-agent-kit/provider-core/node";
import { Effect, Option, Schema, Stream } from "effect";
import { claudeInfo } from "./info";
import { messageReader } from "./messages";
import { openSession, sdkFailure, type Session } from "./program";

const BIN = "claude";
const HOME_VARIABLE = "CLAUDE_CONFIG_DIR";
const DEFAULT_MODEL = "sonnet";
const EFFORT = "effort";
const LISTING_TIMEOUT = "20 seconds";
const { displayName } = claudeInfo;

/** Keeps the user's settings, hooks, tools and permissions out of it. */
const ISOLATION = {
  // Left out, it is all of the user's and the project's settings.
  settingSources: [],
  settings: { disableAllHooks: true },
  // As an argument it works with any version of the program. There is no secret in it.
  settingsDelivery: "argv",
  // As well. It fills in the variables that TOOLS names itself.
  mcpServersDelivery: "argv",
  permissionMode: "dontAsk",
  strictMcpConfig: true,
  // Left out, it is an empty prompt instead of Claude Code's own.
  systemPrompt: { type: "preset", preset: "claude_code" },
} as const satisfies Options;
const NO_COMMANDS = { "disable-slash-commands": null };

/** Where the turn's own tools are. Both are given as variables, so that no argument holds the token. */
const TOOLS: McpHttpServerConfig = {
  type: "http",
  url: `\${${TOOLS_URL}}`,
  headers: { Authorization: `Bearer \${${TOOLS_TOKEN}}` },
  timeout: TOOL_PATIENCE_SEC * 1000,
  // Otherwise it may have to search for them first.
  alwaysLoad: true,
};

/** The program and environment of one instance. */
const programOptions = ({ setup, host }: ProviderInstance) => ({
  ...ISOLATION,
  pathToClaudeCodeExecutable: setup.binaryPath || BIN,
  // No isolated home: Claude Code signs in through the real home's macOS Keychain entry, and
  // without setting sources it already keeps away from the user's settings.
  env: agentEnvironment(
    {
      homeVariable: HOME_VARIABLE,
      apiKeyEnv: (apiKey, baseUrl) => ({ ANTHROPIC_API_KEY: apiKey, ...(baseUrl ? { ANTHROPIC_BASE_URL: baseUrl } : {}) }),
    },
    setup,
    host.env,
    undefined,
  ),
});

const nameOf = (model: string) => chosenModel(model, /^claude-cli:/) ?? DEFAULT_MODEL;

const turnOptions = (request: TurnRequest, settings: TurnSettings, tools: ToolServer | undefined) => {
  const { model, conversation, workspacePath } = request;
  const effort = settings[EFFORT];
  const program = programOptions(request);
  return {
    ...program,
    // It would otherwise go on without the answer of a tool that takes over two minutes.
    ...(tools ? { env: tools.within({ ...program.env, CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: "0" }) } : {}),
    cwd: workspacePath,
    model: nameOf(model),
    includePartialMessages: true,
    // The only servers whose tools the agent has. Any other tool that needs a permission is still turned down.
    mcpServers: tools ? { [TOOL_SERVER]: TOOLS } : {},
    allowedTools: tools?.names.map((name) => `mcp__${TOOL_SERVER}__${name}`) ?? [],
    ...(conversation ? { resume: conversation.nativeSessionId, forkSession: conversation.fork === true } : {}),
    // Not as the SDK's own option: the program says which levels there are, and may know newer ones.
    // It runs a level its model does not have as the next one below it, so there are no fallbackOptions.
    extraArgs: { ...NO_COMMANDS, ...(effort === undefined ? {} : { effort: String(effort) }) },
  } satisfies Options;
};

const modelOf = ({ value, resolvedModel, displayName: label, supportedEffortLevels: levels = [] }: ModelInfo): ProviderModel => ({
  id: value,
  label: label || value,
  ...(resolvedModel && resolvedModel !== value ? { aliases: [resolvedModel] } : {}),
  ...(value === DEFAULT_MODEL ? { isDefault: true } : {}),
  options: levels.length > 0 ? [reasoningOption(EFFORT, "Effort", levels.map((id) => ({ id })))] : [],
});

/** What a client is told when it connects, which includes every model the account may use. No prompt is ever sent. */
const listModels = (instance: ProviderInstance): Effect.Effect<ReadonlyArray<ProviderModel>, TurnFailure> => {
  const failed = (complaint: string, retryable = true) =>
    turnFailure("crashed", `${displayName} did not list its models${complaint ? `: ${complaint}` : ""}`, { retryable });
  return Effect.gen(function* () {
    const cwd = yield* prepared(displayName, () => modelsFolder(instance.host));
    const { query, hasEnded, end } = yield* openSession(Stream.toAsyncIterable(Stream.never), { ...programOptions(instance), cwd, extraArgs: NO_COMMANDS });
    return yield* Effect.tryPromise({ try: () => query.supportedModels(), catch: sdkFailure }).pipe(
      Effect.flatMap((models) => Effect.try({ try: () => models.map(modelOf), catch: sdkFailure })),
      Effect.catch(({ message }) =>
        Effect.gen(function* () {
          if (!hasEnded()) return yield* failed(message);
          const ended = yield* end;
          return yield* failed(ended?.stderr.trim().slice(0, 500) ?? "", ended?.exitCode !== null);
        }),
      ),
    );
  }).pipe(Effect.scoped, Effect.timeoutOrElse({ duration: LISTING_TIMEOUT, orElse: () => Effect.fail(failed("")) }));
};

/** Read the turn to its end. */
const converse = ({ query, hasEnded, end }: Session, request: TurnRequest, bin: string): Effect.Effect<TurnResult, TurnFailure> =>
  Effect.gen(function* () {
    const log = makeTurnLog(request.onOutput);
    const read = messageReader(request.turnId);
    // Not as a stream: that would end by waiting for a message which a stopped program never sends.
    const next = Effect.tryPromise({ try: () => query.next(), catch: sdkFailure });
    let isOver = false;
    while (!isOver) {
      const step = yield* Effect.result(next);
      if (step._tag === "Failure") {
        // How a program ended says more than the SDK makes of it.
        if (!hasEnded()) return yield* turnFailure("failed", step.failure.message, { ...log.facts(), said: log.answer() || undefined });
        break;
      }
      const { done, value } = step.success;
      isOver = done === true;
      if (!value) continue;
      // The SDK does not check what the program sends. One odd message is no reason to lose the turn.
      const output = yield* Effect.option(Effect.try({ try: () => read(value), catch: sdkFailure }));
      if (Option.isSome(output)) log.add(output.value);
    }
    const outcome = turnOutcome(displayName, bin, yield* end, log);
    return outcome instanceof TurnFailure ? yield* outcome : outcome;
  });

const models = modelsPerInstance(listModels);

const decodeAuthStatus = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      loggedIn: Schema.optional(Schema.Boolean),
      email: Schema.optional(Schema.NullOr(Schema.String)),
      subscriptionType: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
);

export const claudeProvider: AgentProvider = {
  info: claudeInfo,
  capabilities: { resume: true, fork: true, images: false, models: true, tools: true },
  missingSetup: () => undefined,
  isPresent: ({ setup, host }) => Effect.sync(() => isInstalled(setup.binaryPath || BIN, host.env)),
  models,
  runTurn: (request) =>
    Effect.gen(function* () {
      const refused = imagesRefused(displayName, request.images);
      if (refused) return yield* refused;
      const settings = yield* settingsFor({ displayName, models: models(request) }, nameOf(request.model), request);
      return yield* withTools(displayName, request.tools, (tools) =>
        Effect.gen(function* () {
          const options = turnOptions(request, settings, tools);
          const session = yield* openSession(request.prompt, options);
          return yield* converse(session, request, options.pathToClaudeCodeExecutable);
        }).pipe(Effect.scoped),
      );
    }),
  signIn: programSignIn(BIN, HOME_VARIABLE, {
    loginArgs: ["auth", "login"],
    hosts: ["claude.ai", "claude.com", "anthropic.com"],
    command: "claude auth login",
    status: (_host, run) =>
      run(["auth", "status"]).pipe(
        Effect.map(({ stdout }) =>
          Option.match(decodeAuthStatus(stdout.trim()), {
            onNone: (): SignInStatus => ({ oauthStatus: "unknown", oauthAccount: null }),
            onSome: (status): SignInStatus => ({
              oauthStatus: status.loggedIn ? "authenticated" : "unauthenticated",
              oauthAccount: status.email ?? status.subscriptionType ?? null,
            }),
          }),
        ),
      ),
  }),
};
