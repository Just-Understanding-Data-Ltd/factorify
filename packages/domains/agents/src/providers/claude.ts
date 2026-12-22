/** Claude Code: `claude -p --output-format stream-json`. */
import { Effect, Option, Schema } from "effect";
import { chosenModel, type CliAgentProvider, type SignInStatus } from "./provider";
import { type AgentLine, classifyToolType, failureLine, type LineEvents, messageEvent, type NormalizedStreamEvent, usageEvents } from "./stream-line";

const decodeAuthStatus = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      loggedIn: Schema.optional(Schema.Boolean),
      email: Schema.optional(Schema.NullOr(Schema.String)),
      subscriptionType: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
);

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
  if (line.is_error === true) {
    const failure = failureLine(turnId, seq, text || `Agent turn failed (${line.subtype ?? "error"})`);
    return { ...failure, turnFailed: true, events: [...failure.events, ...usage] };
  }
  return text ? { finalAssistantText: text, events: [messageEvent(turnId, text, { done: true }), ...usage] } : { events: usage };
};

export const claudeProvider: CliAgentProvider = {
  kind: "cli",
  protocol: "claude-agent-rpc",
  providerId: "claude",
  displayName: "Claude Code",
  defaultModel: "sonnet",
  bin: "claude",
  loginArgs: ["auth", "login"],
  homeVariable: "CLAUDE_CONFIG_DIR",
  turn: ({ model, prompt, nativeSessionId, fork }) => ({
    args: [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--setting-sources",
      "",
      "--settings",
      JSON.stringify({ disableAllHooks: true }),
      "--permission-mode",
      "dontAsk",
      "--disable-slash-commands",
      "--strict-mcp-config",
      "--mcp-config",
      '{"mcpServers":{}}',
      "--model",
      chosenModel(model, /^claude-cli:/) ?? "sonnet",
      ...(nativeSessionId ? ["--resume", nativeSessionId, ...(fork ? ["--fork-session"] : [])] : []),
    ],
    stdinText: `${prompt}\n`,
  }),
  apiKeyEnv: (apiKey, baseUrl) => ({ ANTHROPIC_API_KEY: apiKey, ...(baseUrl ? { ANTHROPIC_BASE_URL: baseUrl } : {}) }),
  readLine: (line, turnId, seq) =>
    line.type === "assistant" ? readAssistant(line, turnId, seq) : line.type === "result" ? readResult(line, turnId, seq) : undefined,
  // No isolateHome: Claude Code signs in through the real home's macOS Keychain entry, and
  // --setting-sources "" already keeps it away from the user's settings.
  signInStatus: (_home, run) =>
    run("claude", ["auth", "status"]).pipe(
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
};
