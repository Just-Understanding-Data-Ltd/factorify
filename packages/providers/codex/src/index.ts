/** Codex: `codex exec --json`. */
import { join } from "node:path";
import {
  type AgentLine,
  chosenModel,
  type LineEvents,
  messageEvent,
  type OptionDescriptor,
  type ProviderModel,
  reasoningOption,
  type SignInStatus,
  usageEvents,
} from "@tx-agent-kit/provider-core";
import {
  type CliAgent,
  cliProvider,
  makeIsolatedHome,
  safeCopyIfNotDesktop,
  statusFromFile,
  TOOL_PATIENCE_SEC,
  TOOL_SERVER,
  TOOLS_TOKEN,
} from "@tx-agent-kit/provider-core/node";
import { Option, Schema } from "effect";
import { codexInfo } from "./info";

const EFFORT = "reasoning_effort";
const SERVICE_TIER = "service_tier";

const decodeAuth = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject));
/** What `auth.json` holds for a sign-in with an account. */
const ACCOUNT = ["tokens", "personal_access_token", "agent_identity"];

const decodeCatalog = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      models: Schema.Array(
        Schema.Struct({
          slug: Schema.String,
          display_name: Schema.optional(Schema.String),
          visibility: Schema.optional(Schema.String),
          default_reasoning_level: Schema.optional(Schema.NullOr(Schema.String)),
          supported_reasoning_levels: Schema.optional(
            Schema.Array(Schema.Struct({ effort: Schema.String, description: Schema.optional(Schema.NullOr(Schema.String)) })),
          ),
          service_tiers: Schema.optional(
            Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String, description: Schema.optional(Schema.NullOr(Schema.String)) })),
          ),
        }),
      ),
    }),
  ),
);

/** `codex debug models`: the models of the account, without those Codex hides from its own picker. */
const readModels = (stdout: string): ReadonlyArray<ProviderModel> | undefined =>
  Option.getOrUndefined(decodeCatalog(stdout))
    ?.models.filter(({ visibility }) => visibility !== "hide")
    .map((model) => {
      const levels = (model.supported_reasoning_levels ?? []).map(({ effort, description }) => ({ id: effort, description: description ?? undefined }));
      const tiers = (model.service_tiers ?? []).map(({ id, name, description }) => ({ id, label: name, ...(description ? { description } : {}) }));
      const options: ReadonlyArray<OptionDescriptor> = [
        ...(levels.length > 0 ? [reasoningOption(EFFORT, "Reasoning effort", levels, model.default_reasoning_level)] : []),
        ...(tiers.length > 0 ? [{ id: SERVICE_TIER, label: "Service tier", type: "select" as const, options: tiers }] : []),
      ];
      return { id: model.slug, label: model.display_name ?? model.slug, options };
    });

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
  if (item.type === "mcp_tool_call") {
    return {
      events: [
        {
          itemId: itemId(`tool_${seq}`),
          itemType: "mcp_tool_call",
          status: item.status === "failed" ? "failed" : status,
          title: item.tool || "Tool",
          detailText: JSON.stringify(item.arguments ?? {}, null, 2),
        },
      ],
    };
  }
  return undefined;
};

export const codexAgent: CliAgent = {
  info: codexInfo,
  capabilities: { resume: true, fork: true, models: true, tools: true },
  bin: "codex",
  homeVariable: "CODEX_HOME",
  chosenModel: (model) => chosenModel(model, /^codex:/, "gpt-5.4-codex"),
  listModels: { start: { args: ["debug", "models"] }, read: readModels },
  // No fallbackOptions: which levels there are depends on the model.
  turn: ({ model, settings, prompt, nativeSessionId, fork, baseUrl, tools }) => {
    const override = (key: string, value: string | number | boolean | ReadonlyArray<string> | undefined) => (value === undefined ? [] : ["-c", `${key}=${JSON.stringify(value)}`]);
    const lend = (key: string, value: string | number | boolean | ReadonlyArray<string>) => override(`mcp_servers.${TOOL_SERVER}.${key}`, value);
    const toolArgs = tools
      ? [
          ...lend("url", tools.url),
          ...lend("bearer_token_env_var", TOOLS_TOKEN),
          ...lend("enabled_tools", tools.names),
          // Nobody is there to approve a call, and these are the caller's own.
          ...lend("default_tools_approval_mode", "approve"),
          // It does not start without them.
          ...lend("required", true),
          ...lend("tool_timeout_sec", TOOL_PATIENCE_SEC),
        ]
      : [];
    const configArgs = [
      ...(model === undefined ? [] : ["--model", model]),
      ...override("model_reasoning_effort", settings[EFFORT]),
      ...override("service_tier", settings[SERVICE_TIER]),
      ...override("openai_base_url", baseUrl),
      ...toolArgs,
    ];
    return {
      // "-" has it read the prompt from its input: an argument could be taken for a flag, and has a maximum length.
      stdinText: prompt,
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
            ...configArgs,
            "-",
          ]
        : ["exec", "--json", "--skip-git-repo-check", "--sandbox", "read-only", ...configArgs, "-"],
    };
  },
  // Unlike OPENAI_API_KEY, this one goes before a ChatGPT sign-in.
  apiKeyEnv: (apiKey) => ({ CODEX_API_KEY: apiKey }),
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
  signIn: {
    loginArgs: ["login", "--device-auth"],
    hosts: ["auth.openai.com", "chatgpt.com", "openai.com"],
    command: "codex login",
    status: ({ home }) =>
      statusFromFile(join(home, ".codex", "auth.json"), (text): SignInStatus => {
        const auth = Option.getOrElse(decodeAuth(text), (): Schema.JsonObject => ({}));
        if (ACCOUNT.some((name) => auth[name])) return { oauthStatus: "authenticated", oauthAccount: "ChatGPT OAuth" };
        return auth["OPENAI_API_KEY"]
          ? { oauthStatus: "authenticated", oauthAccount: "An API key, which is billed" }
          : { oauthStatus: "unauthenticated", oauthAccount: null };
      }),
  },
};

export const codexProvider = cliProvider(codexAgent);
