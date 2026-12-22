/** Claude Code: `claude -p --output-format stream-json`. */
import {
  type AgentLine,
  chosenModel,
  classifyToolType,
  failureLine,
  type LineEvents,
  messageEvent,
  millicentsOf,
  type NormalizedStreamEvent,
  type ProviderModel,
  reasoningOption,
  type SignInStatus,
  usageEvents,
} from "@tx-agent-kit/provider-core";
import { type CliAgent, cliProvider, type CliTurn, TOOL_PATIENCE_SEC, TOOL_SERVER, TOOLS_TOKEN, TOOLS_URL } from "@tx-agent-kit/provider-core/node";
import { Effect, Option, Schema } from "effect";
import { claudeInfo } from "./info";

const DEFAULT_MODEL = "sonnet";
const EFFORT = "effort";

/** The turn's own tools. Claude Code fills in both variables itself, so that no argument holds the token. */
const TOOL_CONFIG = {
  [TOOL_SERVER]: {
    type: "http",
    url: `\${${TOOLS_URL}}`,
    headers: { Authorization: `Bearer \${${TOOLS_TOKEN}}` },
    timeout: TOOL_PATIENCE_SEC * 1000,
    // Otherwise it may have to search for them first.
    alwaysLoad: true,
  },
};

/** Keeps the user's settings, hooks, tools and permissions out of it. */
const isolation = (tools?: CliTurn["tools"]): ReadonlyArray<string> => [
  "--setting-sources",
  "",
  "--settings",
  JSON.stringify({ disableAllHooks: true }),
  "--permission-mode",
  "dontAsk",
  "--disable-slash-commands",
  "--strict-mcp-config",
  "--mcp-config",
  JSON.stringify({ mcpServers: tools ? TOOL_CONFIG : {} }),
  // Anything else is still turned down without asking.
  ...(tools ? ["--allowedTools", tools.names.map((name) => `mcp__${TOOL_SERVER}__${name}`).join(",")] : []),
];

const decodeAuthStatus = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      loggedIn: Schema.optional(Schema.Boolean),
      email: Schema.optional(Schema.NullOr(Schema.String)),
      subscriptionType: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
);

const InitializeAnswer = Schema.fromJsonString(
  Schema.Struct({
    type: Schema.Literal("control_response"),
    response: Schema.Struct({
      response: Schema.Struct({
        models: Schema.Array(
          Schema.Struct({
            value: Schema.String,
            resolvedModel: Schema.optional(Schema.String),
            displayName: Schema.optional(Schema.String),
            supportedEffortLevels: Schema.optional(Schema.Array(Schema.String)),
          }),
        ),
      }),
    }),
  }),
);
const decodeInitializeAnswer = Schema.decodeUnknownOption(InitializeAnswer);

/** What a client is told when it connects, which includes every model the account may use. */
const readModels = (stdout: string): ReadonlyArray<ProviderModel> | undefined =>
  stdout
    .split("\n")
    .flatMap((line) => Option.toArray(decodeInitializeAnswer(line)))[0]
    ?.response.response.models.map(({ value, resolvedModel, displayName, supportedEffortLevels: levels = [] }) => ({
      id: value,
      label: displayName ?? value,
      ...(resolvedModel && resolvedModel !== value ? { aliases: [resolvedModel] } : {}),
      ...(value === DEFAULT_MODEL ? { isDefault: true } : {}),
      options: levels.length > 0 ? [reasoningOption(EFFORT, "Effort", levels.map((id) => ({ id })))] : [],
    }));

/** An "assistant" line: its thinking, tool calls and text. */
const readAssistant = ({ message }: AgentLine, turnId: string, seq: number): LineEvents | undefined => {
  if (typeof message !== "object" || typeof message.content !== "object") return undefined;
  const events: Array<NormalizedStreamEvent> = [];
  let finalAssistantText: string | undefined;
  for (const [i, block] of message.content.entries()) {
    if (block.type === "thinking" && block.thinking) {
      events.push({
        itemId: `${turnId}_think_${seq}_${i}`,
        itemType: "reasoning",
        status: "completed",
        title: block.thinking.slice(0, 80).replace(/\s+/g, " "),
        detailText: block.thinking,
      });
    } else if (block.type === "tool_use" && block.name) {
      const input = block.input ?? {};
      const command = typeof input.command === "string" ? input.command : "";
      const filePath = typeof input.file_path === "string" ? input.file_path : typeof input.path === "string" ? input.path : "";
      events.push({
        itemId: block.id || `${turnId}_tool_${seq}_${i}`,
        itemType: classifyToolType(block.name),
        status: "inProgress",
        title: command || filePath || block.name,
        detailText: JSON.stringify(input, null, 2),
        payloadJson: JSON.stringify({ tool: block.name, command: command || undefined, filePath: filePath || undefined }),
      });
    } else if (block.type === "text" && block.text) {
      finalAssistantText = block.text;
      events.push(messageEvent(turnId, block.text));
    }
  }
  return {
    ...(finalAssistantText !== undefined ? { finalAssistantText } : {}),
    events: [...events, ...usageEvents(turnId, message.usage)],
  };
};

/** The "result" line. One marked is_error is a failed turn, never the assistant's answer, though the CLI exits 0. */
const readResult = (line: AgentLine, turnId: string, seq: number): LineEvents => {
  const text = typeof line.result === "string" ? line.result.trim() : "";
  const usage = usageEvents(turnId, line.usage);
  const cost = line.total_cost_usd === undefined ? {} : { costMillicents: millicentsOf(line.total_cost_usd) };
  if (line.is_error === true) {
    const failure = failureLine(turnId, seq, text || `Agent turn failed (${line.subtype ?? "error"})`);
    return { ...failure, ...cost, turnFailed: true, events: [...failure.events, ...usage] };
  }
  return text
    ? { ...cost, finalAssistantText: text, events: [messageEvent(turnId, text, { done: true }), ...usage] }
    : { ...cost, events: usage };
};

export const claudeAgent: CliAgent = {
  info: claudeInfo,
  capabilities: { resume: true, fork: true, models: true, tools: true },
  bin: "claude",
  homeVariable: "CLAUDE_CONFIG_DIR",
  chosenModel: (model) => chosenModel(model, /^claude-cli:/) ?? DEFAULT_MODEL,
  listModels: {
    // With its input closed after this, there is no turn to run.
    start: {
      args: ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", ...isolation()],
      stdinText: `${JSON.stringify({ type: "control_request", request_id: "models", request: { subtype: "initialize" } })}\n`,
    },
    read: readModels,
  },
  // No fallbackOptions: Claude Code runs a level its model does not have as the next one below it.
  turn: ({ model = DEFAULT_MODEL, settings, prompt, nativeSessionId, fork, tools }) => ({
    args: [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      ...isolation(tools),
      "--model",
      model,
      ...(settings[EFFORT] === undefined ? [] : ["--effort", String(settings[EFFORT])]),
      ...(nativeSessionId ? ["--resume", nativeSessionId, ...(fork ? ["--fork-session"] : [])] : []),
    ],
    stdinText: `${prompt}\n`,
    // It would go on without the answer of a tool that takes over two minutes.
    ...(tools ? { env: { CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: "0" } } : {}),
  }),
  apiKeyEnv: (apiKey, baseUrl) => ({ ANTHROPIC_API_KEY: apiKey, ...(baseUrl ? { ANTHROPIC_BASE_URL: baseUrl } : {}) }),
  readLine: (line, turnId, seq) =>
    line.type === "assistant" ? readAssistant(line, turnId, seq) : line.type === "result" ? readResult(line, turnId, seq) : undefined,
  // No isolateHome: Claude Code signs in through the real home's macOS Keychain entry, and
  // --setting-sources "" already keeps it away from the user's settings.
  signIn: {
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
  },
};

export const claudeProvider = cliProvider(claudeAgent);
