/** Pi: `pi --print --mode json`. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  type AgentLine,
  chosenModel,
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
import { type CliAgent, cliProvider, makeIsolatedHome, safeCopyIfNotDesktop, statusFromFile } from "@tx-agent-kit/provider-core/node";
import { Option, Schema } from "effect";
import { piInfo } from "./info";

const decodeAuth = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject));

const THINKING = "thinking";
const ALWAYS_OFFERED = ["off", "minimal", "low", "medium", "high"];
/** Offered only for a model that says how its vendor names them. */
const WHEN_NAMED = ["xhigh", "max"];

const PiModel = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.String),
  provider: Schema.String,
  reasoning: Schema.optional(Schema.Boolean),
  thinkingLevelMap: Schema.optional(Schema.Record(Schema.String, Schema.NullOr(Schema.String))),
});
const decodeState = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ command: Schema.Literal("get_state"), data: Schema.Struct({ model: PiModel }) })),
);
const decodeModels = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ command: Schema.Literal("get_available_models"), data: Schema.Struct({ models: Schema.Array(PiModel) }) })),
);

const thinkingLevels = ({ reasoning, thinkingLevelMap: named = {} }: typeof PiModel.Type): ReadonlyArray<string> =>
  reasoning ? [...ALWAYS_OFFERED.filter((level) => named[level] !== null), ...WHEN_NAMED.filter((level) => typeof named[level] === "string")] : [];

/** The models of the vendors pi is signed in to. */
const readModels = (stdout: string): ReadonlyArray<ProviderModel> | undefined => {
  const lines = stdout.split("\n");
  const listed = lines.flatMap((line) => Option.toArray(decodeModels(line)))[0]?.data.models;
  const current = lines.flatMap((line) => Option.toArray(decodeState(line)))[0]?.data.model;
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

/** A message in full. pi exits 0 whatever became of it, so only this says that it failed or was cut off. */
const readEnd = ({ message }: AgentLine, turnId: string, seq: number): LineEvents | undefined => {
  if (typeof message !== "object" || message.role !== "assistant") return undefined;
  const { content, usage, stopReason = "stop", errorMessage } = message;
  const blocks = typeof content === "object" ? content : [];
  const text = blocks
    .flatMap((block) => (block.type === "text" && block.text ? [block.text] : []))
    .join("")
    .trim();
  const failure = ["error", "aborted", "length"].includes(stopReason)
    ? { ...failureLine(turnId, seq, errorMessage ?? `pi stopped before it was done (${stopReason})`), turnFailed: true }
    : undefined;
  return {
    ...(text ? { finalAssistantText: text } : {}),
    ...failure,
    ...(usage?.cost?.total === undefined ? {} : { addedCostMillicents: millicentsOf(usage.cost.total) }),
    events: [
      ...blocks.flatMap((block) => (block.type === "thinking" && block.thinking ? [thinkingEvent(turnId, block.thinking, false)] : [])),
      ...(text ? [messageEvent(turnId, text, { done: true })] : []),
      ...(failure?.events ?? []),
      ...usageEvents(turnId, usage),
    ],
  };
};

/** Without tools, or anything of the user's or the project's. */
const BARE = ["--no-extensions", "--no-tools", "--no-skills", "--no-context-files", "--no-prompt-templates"];

export const piAgent: CliAgent = {
  info: piInfo,
  capabilities: { resume: true, fork: true, models: true },
  bin: "pi",
  homeVariable: "PI_CODING_AGENT_DIR",
  chosenModel: (model) => chosenModel(model, /^pi:/, "pi-default"),
  listModels: {
    start: {
      args: ["--mode", "rpc", "--no-session", ...BARE],
      stdinText: `${["get_state", "get_available_models"].map((type) => JSON.stringify({ id: type, type })).join("\n")}\n`,
    },
    read: readModels,
  },
  // No fallbackOptions: pi quietly changes a level that its model does not have.
  turn: ({ model, settings, prompt, nativeSessionId, fork, apiKey, sessionDir }) => ({
    // As an argument it could be taken for a flag or a file, and has a maximum length.
    stdinText: prompt,
    args: [
      "--print",
      "--mode",
      "json",
      ...BARE,
      ...(sessionDir ? ["--session-dir", sessionDir] : []),
      ...(model === undefined ? [] : ["--model", model]),
      ...(settings[THINKING] === undefined ? [] : ["--thinking", String(settings[THINKING])]),
      // pi names a different variable per model vendor, so the key can only be an argument.
      ...(apiKey ? ["--api-key", apiKey] : []),
      ...(nativeSessionId ? [fork ? "--fork" : "--session", nativeSessionId] : []),
    ],
  }),
  apiKeyEnv: () => ({}),
  readLine: (line, turnId, seq) => (line.type === "message_update" ? readUpdate(line, turnId) : line.type === "message_end" ? readEnd(line, turnId, seq) : undefined),
  isolateHome: (realHome, isolatedHome) => {
    makeIsolatedHome(realHome, isolatedHome, [".pi/agent", ".pi/sessions"]);
    const agentDir = join(isolatedHome, ".pi", "agent");
    for (const file of ["auth.json", "settings.json"]) safeCopyIfNotDesktop(join(realHome, ".pi", "agent", file), join(agentDir, file));
    // Prefer the models.json staged outside ~/Desktop when the worker was deployed.
    const staged = join(realHome, ".local", "opt", "factorify", "pi-models.json");
    safeCopyIfNotDesktop(existsSync(staged) ? staged : join(realHome, ".pi", "agent", "models.json"), join(agentDir, "models.json"));
    return { env: { HOME: isolatedHome, PI_CODING_AGENT_DIR: agentDir }, sessionDir: join(isolatedHome, ".pi", "sessions") };
  },
  signIn: {
    loginArgs: ["auth", "login"],
    // pi signs in to whichever model vendor the operator picks.
    hosts: ["claude.ai", "claude.com", "anthropic.com", "chatgpt.com", "openai.com", "google.com"],
    command: "pi auth login",
    status: ({ home }) =>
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
  },
};

export const piProvider = cliProvider(piAgent);
