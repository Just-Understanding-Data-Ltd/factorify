/** Pi: `pi --print --mode json`. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Option, Schema } from "effect";
import { makeIsolatedHome, safeCopyIfNotDesktop, statusFromFile } from "./files";
import { chosenModel, type CliAgentProvider, type SignInStatus } from "./provider";
import { type AgentLine, type LineEvents, messageEvent, type NormalizedStreamEvent, usageEvents } from "./stream-line";

const decodeAuth = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject));

const thinkingEvent = (turnId: string, text: string, append: boolean): NormalizedStreamEvent => ({
  itemId: `${turnId}_think`,
  itemType: "reasoning",
  status: append ? "inProgress" : "completed",
  title: append ? "Reasoning" : text.slice(0, 80).replace(/\s+/g, " "),
  detailText: text,
  appendDelta: append,
});

const readUpdate = ({ assistantMessageEvent: update, usage }: AgentLine, turnId: string): LineEvents | undefined => {
  if (!update) return undefined;
  const used = usageEvents(turnId, usage);
  if (update.type === "thinking_delta" && update.delta) return { events: [thinkingEvent(turnId, update.delta, true), ...used] };
  if (update.type === "text_delta" && update.delta) {
    return { assistantDelta: update.delta, events: [messageEvent(turnId, update.delta, { append: true }), ...used] };
  }
  return { events: used };
};

const readEnd = ({ message, usage }: AgentLine, turnId: string): LineEvents | undefined => {
  if (typeof message !== "object" || message.role !== "assistant") return undefined;
  const blocks = typeof message.content === "object" ? message.content : [];
  const text = blocks
    .flatMap((block) => (block.type === "text" && block.text ? [block.text] : []))
    .join("")
    .trim();
  return {
    ...(text ? { finalAssistantText: text } : {}),
    events: [
      ...blocks.flatMap((block) => (block.type === "thinking" && block.thinking ? [thinkingEvent(turnId, block.thinking, false)] : [])),
      ...(text ? [messageEvent(turnId, text, { done: true })] : []),
      ...usageEvents(turnId, message.usage ?? usage),
    ],
  };
};

export const piProvider: CliAgentProvider = {
  kind: "cli",
  protocol: "pi-rpc",
  providerId: "pi",
  displayName: "Pi Agent",
  defaultModel: "auto",
  bin: "pi",
  loginArgs: ["auth", "login"],
  homeVariable: "PI_CODING_AGENT_DIR",
  turn: ({ model, prompt, nativeSessionId, fork, apiKey, sessionDir }) => {
    const chosen = chosenModel(model, /^pi:/, "pi-default");
    return {
      args: [
        "--print",
        "--mode",
        "json",
        "--no-extensions",
        "--no-tools",
        "--no-skills",
        "--no-context-files",
        "--no-prompt-templates",
        ...(sessionDir ? ["--session-dir", sessionDir] : []),
        ...(chosen === undefined ? [] : ["--model", chosen]),
        // pi names a different variable per model vendor, so the key can only be an argument.
        ...(apiKey ? ["--api-key", apiKey] : []),
        ...(nativeSessionId ? [fork ? "--fork" : "--session", nativeSessionId] : []),
        prompt,
      ],
    };
  },
  apiKeyEnv: () => ({}),
  readLine: (line, turnId) =>
    line.type === "message_update" ? readUpdate(line, turnId) : line.type === "message_end" || line.type === "turn_end" ? readEnd(line, turnId) : undefined,
  isolateHome: (realHome, isolatedHome) => {
    makeIsolatedHome(realHome, isolatedHome, [".pi/agent", ".pi/sessions"]);
    const agentDir = join(isolatedHome, ".pi", "agent");
    for (const file of ["auth.json", "settings.json"]) safeCopyIfNotDesktop(join(realHome, ".pi", "agent", file), join(agentDir, file));
    // Prefer the models.json staged outside ~/Desktop when the worker was deployed.
    const staged = join(realHome, ".local", "opt", "factorify", "pi-models.json");
    safeCopyIfNotDesktop(existsSync(staged) ? staged : join(realHome, ".pi", "agent", "models.json"), join(agentDir, "models.json"));
    return { env: { HOME: isolatedHome, PI_CODING_AGENT_DIR: agentDir }, sessionDir: join(isolatedHome, ".pi", "sessions") };
  },
  signInStatus: (home) =>
    statusFromFile(join(home, ".pi", "agent", "auth.json"), (text) =>
      Option.match(decodeAuth(text), {
        onNone: (): SignInStatus => ({ oauthStatus: "unknown", oauthAccount: null }),
        onSome: (auth): SignInStatus => {
          const vendors = Object.keys(auth);
          return vendors.length > 0
            ? { oauthStatus: "authenticated", oauthAccount: vendors.join(", ") }
            : { oauthStatus: "unauthenticated", oauthAccount: null };
        },
      }),
    ),
};
