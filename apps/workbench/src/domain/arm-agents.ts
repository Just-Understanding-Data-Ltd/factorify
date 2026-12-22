/** The agents of a factory as an arm sets them: what may be chosen for each, and the arm's config after a choice. */
import { findModel, type OptionDescriptor, type ProviderModel, REASONING_LEVELS, type ReasoningLevel } from "@tx-agent-kit/provider-core/model";
import type { AgentChoice, AskedAgent } from "@tx-agent-kit/sdk/protocol";
import { AgentSettings, choose, type NamedAgent } from "@tx-agent-kit/sdk/settings";
import { Option, Result, Schema } from "effect";
import type { BanditArmRow, ProviderCredentialView } from "./types";

/** Who answered besides its name: the instance, the model, each setting, and the tools it was given. */
export const choiceDetails = ({ instanceId, model, reasoning, options = {}, tools = [] }: AskedAgent): ReadonlyArray<string> => [
  instanceId,
  model ?? "default model",
  ...(reasoning === undefined ? [] : [`reasoning ${reasoning}`]),
  ...Object.entries(options).map(([id, value]) => `${id} ${typeof value === "boolean" ? (value ? "on" : "off") : value}`),
  ...(tools.length === 0 ? [] : [`tools ${tools.join(", ")}`]),
];

const decodeNamed = Schema.decodeUnknownOption(Schema.Record(Schema.String, AgentSettings));
const decodeOwn = Schema.decodeUnknownOption(AgentSettings);

const namedSettings = (config: Schema.JsonObject) => Option.getOrElse(decodeNamed(config["agents"]), () => ({}));

/** What the arm itself sets for an agent, or, for a factory that names none, for whoever answers. */
const settingsIn = (config: Schema.JsonObject, agent: NamedAgent | undefined): AgentSettings => {
  if (agent) return new Map(Object.entries<AgentSettings>(namedSettings(config))).get(agent.name) ?? {};
  const { provider, model, reasoning } = config;
  return Option.getOrElse(
    decodeOwn({ ...(provider ? { instanceId: provider } : {}), ...(model ? { model } : {}), ...(reasoning ? { reasoning } : {}) }),
    () => ({}),
  );
};

/** The arm's config with other settings for an agent. */
export const withSettings = (config: Schema.JsonObject, agent: NamedAgent | undefined, settings: AgentSettings): Schema.JsonObject => {
  if (agent) {
    const { agents: _, ...rest } = config;
    const { [agent.name]: __, ...others }: Record<string, AgentSettings> = namedSettings(config);
    const agents = { ...others, ...(Object.keys(settings).length > 0 ? { [agent.name]: settings } : {}) };
    return Object.keys(agents).length > 0 ? { ...rest, agents } : rest;
  }
  const { provider: _, model: __, reasoning: ___, ...rest } = config;
  const { instanceId, model, reasoning } = settings;
  return { ...rest, ...(instanceId ? { provider: instanceId } : {}), ...(model ? { model } : {}), ...(reasoning ? { reasoning } : {}) };
};

export interface AgentForm {
  readonly agent: NamedAgent | undefined;
  /** What the arm sets. */
  readonly set: AgentSettings;
  /** Who would answer without that. */
  readonly inherited: AgentChoice;
  /** The models of the instance that answers, or null when no worker has listed them yet. */
  readonly models: ReadonlyArray<ProviderModel> | null;
  /** The model that answers when the arm sets none. */
  readonly inheritedModel: string;
  /** The reasoning levels its model takes: all of them while nothing says which. */
  readonly levels: ReadonlyArray<ReasoningLevel>;
  /** The model's other settings. */
  readonly options: ReadonlyArray<OptionDescriptor>;
}

const FALLBACK: AgentChoice = { instanceId: "claude" };

export const agentForm = (config: Schema.JsonObject, agent: NamedAgent | undefined, providers: ReadonlyArray<ProviderCredentialView>): AgentForm => {
  const under = (arm: Schema.JsonObject): AgentChoice =>
    Result.match(choose(arm, agent ? { agent } : {}), { onFailure: () => FALLBACK, onSuccess: ({ choice }) => choice });
  const set = settingsIn(config, agent);
  const inherited = under(withSettings(config, agent, {}));
  const { model: _, options: __, ...withoutModel } = set;
  const { instanceId, model } = under(config);
  const provider = providers.find(({ providerId }) => providerId === instanceId);
  const offered = provider?.offered ?? null;
  const usual = provider?.defaultModel ?? undefined;
  const settings = offered ? (findModel(offered.models, model ?? usual)?.options ?? offered.fallbackOptions) : null;
  const reasoning = settings?.flatMap((option) => (option.type === "select" && option.role === "reasoning" ? option.options.map(({ id }) => id) : []));
  return {
    agent,
    set,
    inherited,
    models: offered?.models ?? null,
    inheritedModel: under(withSettings(config, agent, withoutModel)).model ?? usual ?? (offered && findModel(offered.models, undefined)?.id) ?? "default model",
    // Some agents call no reasoning at all "off".
    levels: reasoning ? REASONING_LEVELS.filter((level) => reasoning.includes(level) || (level === "none" && reasoning.includes("off"))) : REASONING_LEVELS,
    // The arm's own settings, for agents without a name, have no room for more.
    options: agent && settings ? settings.filter((option) => !(option.type === "select" && option.role === "reasoning")) : [],
  };
};

const cleaned = ({ instanceId, model, reasoning, options = {}, instructions }: { readonly [K in keyof AgentSettings]?: AgentSettings[K] | undefined }): AgentSettings => ({
  ...(instanceId ? { instanceId } : {}),
  ...(model ? { model } : {}),
  ...(reasoning ? { reasoning } : {}),
  ...(Object.keys(options).length > 0 ? { options } : {}),
  ...(instructions === undefined ? {} : { instructions }),
});

/** Settings belong to the model, so another model starts without them. An empty id takes the choice back. */
export const chooseInstance = ({ instructions }: AgentSettings, instanceId: string): AgentSettings => cleaned({ instanceId, instructions });
export const chooseModel = ({ instanceId, instructions }: AgentSettings, model: string): AgentSettings => cleaned({ instanceId, model, instructions });
export const chooseReasoning = (set: AgentSettings, level: string): AgentSettings =>
  cleaned({ ...set, reasoning: REASONING_LEVELS.find((each) => each === level) });
export const chooseOption = (set: AgentSettings, option: OptionDescriptor, value: string): AgentSettings => {
  const { [option.id]: _, ...others } = set.options ?? {};
  return cleaned({ ...set, options: value === "" ? others : { ...others, [option.id]: option.type === "boolean" ? value === "true" : value } });
};

/** What an arm sets for the agents, in a few words, or null when it changes none. */
export const armAgentsLine = (config: Schema.JsonObject, agents: ReadonlyArray<NamedAgent>): string | null => {
  const lines = (agents.length > 0 ? agents : [undefined]).flatMap((agent) => {
    const { instanceId, model, reasoning, options = {}, instructions } = settingsIn(config, agent);
    const parts = [instanceId, model, reasoning, ...Object.entries(options).map(([id, value]) => `${id}=${value}`), instructions === undefined ? undefined : "instructions"];
    const said = parts.filter((part) => part !== undefined).join(" · ");
    return said === "" ? [] : [agent ? `${agent.name}: ${said}` : said];
  });
  return lines.length > 0 ? lines.join(", ") : null;
};

export const ARM_ROLES = ["baseline", "gepa", "mipro", "explore", "custom"] as const;

/** The request for a new arm like `arm` with this config. The control plane stamps its own marks on it. */
export const armLike = (arm: BanditArmRow, slug: string, config: Schema.JsonObject) => {
  const { role, configHash: _, createdBy: __, ...settings } = config;
  return {
    factoryId: arm.factory_id,
    slug: slug.trim(),
    role: ARM_ROLES.find((each) => each === role) ?? "explore",
    status: arm.status === "candidate" ? "candidate" : "active",
    parentArmId: arm.id,
    configJson: JSON.stringify(settings),
  } as const;
};

/** What the arm's trials say of it so far: the counts of its Beta distribution, and its mean. */
export const armBelief = ({ reward_sum: rewards, trials, ci95 }: BanditArmRow) => {
  const alpha = 1 + Math.max(0, rewards ?? 0);
  const beta = 1 + Math.max(0, (trials ?? 0) - (rewards ?? 0));
  return { alpha, beta, mean: ci95 && Number.isFinite(ci95.mean) ? ci95.mean : alpha / (alpha + beta) };
};
