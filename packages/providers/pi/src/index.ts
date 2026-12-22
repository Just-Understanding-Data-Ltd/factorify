/** Pi: `pi --mode rpc`. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { chosenModel, type ProviderModel, reasoningOption, type SignInStatus } from "@tx-agent-kit/provider-core";
import {
  cliProvider,
  makeIsolatedHome,
  readAuthFile,
  safeCopyIfNotDesktop,
  statusFromFile,
  type TalkingAgent,
  TOOL_PATIENCE_SEC,
  TOOL_SERVER,
  TOOLS_TOKEN,
  TOOLS_URL,
  writeKept,
} from "@tx-agent-kit/provider-core/node";
import { piInfo } from "./info";
import { commands, hear, type PiModel, readRecord } from "./rpc";

const THINKING = "thinking";
const ALWAYS_OFFERED = ["off", "minimal", "low", "medium", "high"];
/** Offered only for a model that says how its vendor names them. */
const WHEN_NAMED = ["xhigh", "max"];

const thinkingLevels = ({ reasoning, thinkingLevelMap: named = {} }: PiModel): ReadonlyArray<string> =>
  reasoning ? [...ALWAYS_OFFERED.filter((level) => named[level] !== null), ...WHEN_NAMED.filter((level) => typeof named[level] === "string")] : [];

/** The models of the vendors pi is signed in to. */
const readModels = (stdout: string): ReadonlyArray<ProviderModel> | undefined => {
  let listed: ReadonlyArray<PiModel> | undefined;
  let current: PiModel | undefined;
  for (const line of stdout.split("\n")) {
    const record = readRecord(line);
    if (record?.type !== "response" || !record.success) continue;
    if (record.command === "get_available_models") listed = record.data.models;
    if (record.command === "get_state") current = record.data.model;
  }
  return listed?.map((model) => {
    const { id, name, provider } = model;
    const levels = thinkingLevels(model);
    return {
      id: `${provider}/${id}`,
      label: name ?? id,
      // Two vendors may have a model of the same name, and pi picks one of them itself.
      ...(listed.filter((other) => other.id === id).length === 1 ? { aliases: [id] } : {}),
      ...(current?.id === id && current.provider === provider ? { isDefault: true } : {}),
      options: levels.length > 0 ? [reasoningOption(THINKING, "Thinking", levels.map((level) => ({ id: level })))] : [],
    };
  });
};

const NOTHING_OF_THE_USERS = [
  "--no-skills",
  "--no-context-files",
  "--no-prompt-templates",
  // The user's settings are copied, and may say to trust every project.
  "--no-approve",
  // Or pi installs the packages those settings name, and asks for new lists of models during a turn.
  "--offline",
];
/** Without tools, or anything of the user's or the project's. `--no-extensions` leaves out MCP servers too. */
const BARE = ["--no-extensions", "--no-tools", ...NOTHING_OF_THE_USERS];

/** pi fills in only headers and not the address of a server in its settings, so an extension of ours registers the turn's own. */
const TOOL_EXTENSION = `export default (pi) => pi.registerMcpServer(${JSON.stringify(TOOL_SERVER)}, {
  url: process.env.${TOOLS_URL},
  headers: { Authorization: "Bearer " + process.env.${TOOLS_TOKEN} },
  exposure: "direct",
  timeout: ${TOOL_PATIENCE_SEC},
});
`;
/** With the turn's tools and no other: a list that names one of a server's tools leaves out the rest of them all. */
const withOnly = (names: ReadonlyArray<string>, extension: string): ReadonlyArray<string> => [
  "--no-extensions",
  "--extension",
  "builtin:mcp",
  "--extension",
  extension,
  "--tools",
  names.map((name) => `mcp__${TOOL_SERVER}__${name}`).join(","),
  ...NOTHING_OF_THE_USERS,
];

export const piAgent: TalkingAgent = {
  info: piInfo,
  capabilities: { resume: true, fork: true, models: true, tools: true },
  bin: "pi",
  homeVariable: "PI_CODING_AGENT_DIR",
  chosenModel: (model) => chosenModel(model, /^pi:/, "pi-default"),
  listModels: {
    start: {
      args: ["--mode", "rpc", "--no-session", ...BARE],
      stdinText: commands({ type: "get_state" }, { type: "get_available_models" }),
    },
    read: readModels,
  },
  // No fallbackOptions: pi quietly changes a level that its model does not have.
  turn: ({ model, settings, prompt, nativeSessionId, fork, apiKey, sessionDir, tools, toolConfig }) => ({
    // The state is what tells the id of the conversation.
    stdinText: commands({ type: "get_state" }, { type: "prompt", message: prompt }),
    args: [
      "--mode",
      "rpc",
      ...(tools && toolConfig ? withOnly(tools.names, toolConfig) : BARE),
      ...(sessionDir ? ["--session-dir", sessionDir] : []),
      ...(model === undefined ? [] : ["--model", model]),
      ...(settings[THINKING] === undefined ? [] : ["--thinking", String(settings[THINKING])]),
      // An argument, which others on the machine can see until pi renames itself as it starts. A variable has another
      // name for each model vendor, and pi would use the user's own sign-in with that vendor instead.
      ...(apiKey ? ["--api-key", apiKey] : []),
      ...(nativeSessionId ? [fork ? "--fork" : "--session", nativeSessionId] : []),
    ],
  }),
  apiKeyEnv: () => ({}),
  hear,
  isolateHome: (realHome, isolatedHome) => {
    makeIsolatedHome(realHome, isolatedHome, [".pi/agent", ".pi/sessions"]);
    const agentDir = join(isolatedHome, ".pi", "agent");
    for (const file of ["auth.json", "settings.json"]) safeCopyIfNotDesktop(join(realHome, ".pi", "agent", file), join(agentDir, file));
    // Prefer the models.json staged outside ~/Desktop when the worker was deployed.
    const staged = join(realHome, ".local", "opt", "factorify", "pi-models.json");
    safeCopyIfNotDesktop(existsSync(staged) ? staged : join(realHome, ".pi", "agent", "models.json"), join(agentDir, "models.json"));
    const toolConfig = join(isolatedHome, ".pi", "factorify-tools.js");
    writeKept(toolConfig, TOOL_EXTENSION);
    return { env: { HOME: isolatedHome, PI_CODING_AGENT_DIR: agentDir }, sessionDir: join(isolatedHome, ".pi", "sessions"), toolConfig };
  },
  signIn: {
    loginArgs: ["auth", "login"],
    // pi signs in to whichever model vendor the operator picks.
    hosts: ["claude.ai", "claude.com", "anthropic.com", "chatgpt.com", "openai.com", "google.com"],
    command: "pi auth login",
    status: ({ home }) =>
      statusFromFile(join(home, ".pi", "agent", "auth.json"), (text): SignInStatus => {
        const auth = readAuthFile(text);
        if (auth === undefined) return { oauthStatus: "unknown", oauthAccount: null };
        const vendors = Object.keys(auth);
        return vendors.length > 0
          ? { oauthStatus: "authenticated", oauthAccount: vendors.join(", ") }
          : { oauthStatus: "unauthenticated", oauthAccount: null };
      }),
  },
};

export const piProvider = cliProvider(piAgent);
