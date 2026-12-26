/** The agents of a factory as an arm sets them: what may be chosen for each, and the arm's config after a choice. */
import { ARM_MARKS, ArmRoleSchema } from "@factorify/application/control-plane/schemas";
import { findModel, type OptionDescriptor, type ProviderModel, REASONING_LEVELS, type ReasoningLevel } from "@factorify/provider-core/model";
import { type AgentChoice, type Answerer, type AskedAgent, isAtReserveSignature, isTurnedAway } from "@factorify/sdk/protocol";
import { AgentSettings, choose, type NamedAgent } from "@factorify/sdk/settings";
import { Option, Result, Schema } from "effect";
import type { BanditArmRow, ProviderCredentialView } from "./types";

/** How much an agent thinks, and each of its other settings, as far as they are set. */
const settingDetails = ({ reasoning, options = {} }: Pick<AgentChoice, "reasoning" | "options">): ReadonlyArray<string> => [
  ...(reasoning === undefined ? [] : [`reasoning ${reasoning}`]),
  ...Object.entries(options).map(([id, value]) => `${id} ${typeof value === "boolean" ? (value ? "on" : "off") : value}`),
];

export const answererName = ({ instanceId, model }: Answerer): string => `${instanceId} ${model ?? "default model"}`;

/** Who comes next, one after the other. */
const fallbackDetails = (fallbacks: ReadonlyArray<Answerer> = []): ReadonlyArray<string> => (fallbacks.length === 0 ? [] : [`or else ${fallbacks.map(answererName).join(", then ")}`]);

/** What kept an agent from answering, in words. */
export const whyNot = (signature: string): string => {
  if (isAtReserveSignature(signature)) return "was down to its reserve";
  if (isTurnedAway(signature)) return "had no room left";
  return signature === "agent_signed_out" ? "was signed out" : `failed with ${signature}`;
};

/** Who answered besides its name: the instance, the model, each setting, the tools it was given, and whom it stood in for. */
export const choiceDetails = ({ tools = [], standsInFor, failedWith, ...choice }: AskedAgent): ReadonlyArray<string> => [
  choice.instanceId,
  choice.model ?? "default model",
  ...settingDetails(choice),
  ...(tools.length === 0 ? [] : [`tools ${tools.join(", ")}`]),
  ...(standsInFor ? [`stood in for ${answererName(standsInFor)}, which ${whyNot(standsInFor.because)}`] : []),
  ...(failedWith === undefined ? [] : [whyNot(failedWith)]),
];

const decodeNamed = Schema.decodeUnknownOption(Schema.Record(Schema.String, AgentSettings));
const decodeOwn = Schema.decodeUnknownOption(AgentSettings);

const namedSettings = (config: Schema.JsonObject) => Option.getOrElse(decodeNamed(config["agents"]), () => ({}));

/** What the arm itself sets for an agent, or, for a factory that names none, for whoever answers. */
const settingsIn = (config: Schema.JsonObject, agent: NamedAgent | undefined): AgentSettings => {
  if (agent) return new Map(Object.entries<AgentSettings>(namedSettings(config))).get(agent.name) ?? {};
  const { provider, model, reasoning, fallbacks } = config;
  return Option.getOrElse(
    decodeOwn({ ...(provider ? { instanceId: provider } : {}), ...(model ? { model } : {}), ...(reasoning ? { reasoning } : {}), ...(fallbacks ? { fallbacks } : {}) }),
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
  const { provider: _, model: __, reasoning: ___, fallbacks: ____, ...rest } = config;
  const { instanceId, model, reasoning, fallbacks } = settings;
  return { ...rest, ...(instanceId ? { provider: instanceId } : {}), ...(model ? { model } : {}), ...(reasoning ? { reasoning } : {}), ...(fallbacks ? { fallbacks } : {}) };
};

interface AgentForm {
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

const cleaned = ({ instanceId, model, reasoning, options = {}, instructions, fallbacks = [] }: { readonly [K in keyof AgentSettings]?: AgentSettings[K] | undefined }): AgentSettings => ({
  ...(instanceId ? { instanceId } : {}),
  ...(model ? { model } : {}),
  ...(reasoning ? { reasoning } : {}),
  ...(Object.keys(options).length > 0 ? { options } : {}),
  ...(instructions === undefined ? {} : { instructions }),
  ...(fallbacks.length === 0 ? {} : { fallbacks }),
});

/** Settings and fallbacks belong to the model, so another model starts without them. An empty id takes the choice back. */
export const chooseInstance = ({ instructions }: AgentSettings, instanceId: string): AgentSettings => cleaned({ instanceId, instructions });
export const chooseModel = ({ instanceId, instructions }: AgentSettings, model: string): AgentSettings => cleaned({ instanceId, model, instructions });
export const chooseReasoning = (set: AgentSettings, level: string): AgentSettings =>
  cleaned({ ...set, reasoning: REASONING_LEVELS.find((each) => each === level) });
export const chooseOption = (set: AgentSettings, option: OptionDescriptor, value: string): AgentSettings => {
  const { [option.id]: _, ...others } = set.options ?? {};
  return cleaned({ ...set, options: value === "" ? others : { ...others, [option.id]: option.type === "boolean" ? value === "true" : value } });
};

/** What an arm sets, each thing under its name: the settings of the workflow itself, then those of its agents. */
export const armSettings = (config: Schema.JsonObject): ReadonlyArray<{ readonly name: string; readonly value: string }> => {
  const { agents: _, fallbacks: __, ...own } = config;
  const ofAgent = ({ instanceId, model, instructions, fallbacks, ...settings }: AgentSettings) =>
    [instanceId, model, ...settingDetails(settings), instructions === undefined ? undefined : "instructions of its own", ...fallbackDetails(fallbacks)].filter((part) => part !== undefined).join(", ");
  return [
    ...Object.entries(own).flatMap(([name, value]) => (ARM_MARKS.has(name) ? [] : [{ name, value: typeof value === "string" ? value : JSON.stringify(value) }])),
    { name: "fallbacks", value: fallbackDetails(settingsIn(config, undefined).fallbacks).join() },
    ...Object.entries<AgentSettings>(namedSettings(config)).map(([name, settings]) => ({ name, value: ofAgent(settings) })),
  ].filter(({ value }) => value !== "");
};

/** The request for a new arm like `arm` with this config. The control plane stamps its own marks on it. */
export const armLike = (arm: BanditArmRow, slug: string, config: Schema.JsonObject) =>
  ({
    factoryId: arm.factory_id,
    slug: slug.trim(),
    role: ArmRoleSchema.literals.find((role) => role === config["role"]) ?? "explore",
    status: arm.status === "candidate" ? "candidate" : "active",
    parentArmId: arm.id,
    configJson: JSON.stringify(Object.fromEntries(Object.entries(config).filter(([key]) => !ARM_MARKS.has(key)))),
  }) as const;

/** The names that a new arm of this factory can't have. A run may name its arm, so two with one name can't be told apart. */
export const namesTaken = (arms: ReadonlyArray<BanditArmRow>, factoryId: string): ReadonlyArray<string> => arms.flatMap((arm) => (arm.factory_id === factoryId ? [arm.slug] : []));

/** The first of "warm-2", "warm-3" and so on that is not taken. */
export const nameLike = (slug: string, taken: ReadonlyArray<string>, at = 2): string => (taken.includes(`${slug}-${at}`) ? nameLike(slug, taken, at + 1) : `${slug}-${at}`);
