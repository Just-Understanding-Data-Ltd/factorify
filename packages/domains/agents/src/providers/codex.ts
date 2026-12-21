/** Codex: `codex exec --json`. */
import { join } from "node:path";
import { makeIsolatedHome, safeCopyIfNotDesktop, statusFromFile } from "./files";
import { chosenModel, type CliAgentProvider } from "./provider";
import { type AgentLine, type LineEvents, messageEvent, usageEvents } from "./stream-line";

/** Codex restarts item ids (item_0, item_1, ...) in every run, so they are scoped to the turn. */
const readItem = ({ type, item }: AgentLine, turnId: string, seq: number): LineEvents | undefined => {
  if (!item) return undefined;
  const status = type === "item.completed" ? "completed" : "inProgress";
  const itemId = (fallback: string) => (item.id ? `${turnId}_${item.id}` : `${turnId}_${fallback}`);
  if (item.type === "agent_message" && item.text) {
    return {
      finalAssistantText: item.text,
      events: [messageEvent(turnId, item.text, { done: status === "completed", itemId: itemId("msg") })],
    };
  }
  if (item.type === "reasoning" && item.text) {
    return {
      events: [
        {
          itemId: itemId(`reason_${seq}`),
          itemType: "reasoning",
          status,
          title: item.text.slice(0, 80).replace(/\s+/g, " "),
          detailText: item.text,
        },
      ],
    };
  }
  if (item.type === "command_execution") {
    return {
      events: [
        {
          itemId: itemId(`cmd_${seq}`),
          itemType: "command_execution",
          status,
          title: item.command || "command",
          detailText: item.aggregated_output || "",
          payloadJson: JSON.stringify({ command: item.command ?? "", exitCode: item.exit_code ?? 0 }),
        },
      ],
    };
  }
  return undefined;
};

export const codexProvider: CliAgentProvider = {
  kind: "cli",
  protocol: "codex-app-server",
  providerId: "codex",
  displayName: "Codex (OpenAI)",
  defaultModel: "auto",
  bin: "codex",
  loginArgs: ["login", "--device-auth"],
  homeVariable: "CODEX_HOME",
  turn: ({ model, prompt, nativeSessionId, fork }) => {
    const chosen = chosenModel(model, /^codex:/, "gpt-5.4-codex");
    const modelArgs = chosen === undefined ? [] : ["--model", chosen];
    return {
      args: nativeSessionId
        ? [
            "exec",
            fork ? "fork" : "resume",
            nativeSessionId,
            "--json",
            "--skip-git-repo-check",
            // These two have no --sandbox flag; the config override keeps them read-only whatever
            // the copied ~/.codex/config.toml says.
            "-c",
            'sandbox_mode="read-only"',
            ...modelArgs,
            prompt,
          ]
        : ["exec", "--json", "--skip-git-repo-check", "--sandbox", "read-only", ...modelArgs, prompt],
    };
  },
  apiKeyEnv: (apiKey, baseUrl) => ({ OPENAI_API_KEY: apiKey, ...(baseUrl ? { OPENAI_BASE_URL: baseUrl } : {}) }),
  readLine: (line, turnId, seq) =>
    line.type === "item.completed" || line.type === "item.started"
      ? readItem(line, turnId, seq)
      : line.type === "turn.completed"
        ? { events: usageEvents(turnId, line.usage) }
        : undefined,
  isolateHome: (realHome, isolatedHome) => {
    makeIsolatedHome(realHome, isolatedHome, [".codex"]);
    const codexHome = join(isolatedHome, ".codex");
    for (const file of ["auth.json", "config.toml"]) safeCopyIfNotDesktop(join(realHome, ".codex", file), join(codexHome, file));
    return { env: { HOME: isolatedHome, CODEX_HOME: codexHome } };
  },
  signInStatus: (home) =>
    statusFromFile(join(home, ".codex", "auth.json"), (text) =>
      text.includes("token")
        ? { oauthStatus: "authenticated", oauthAccount: "ChatGPT OAuth" }
        : { oauthStatus: "unauthenticated", oauthAccount: null },
    ),
};
