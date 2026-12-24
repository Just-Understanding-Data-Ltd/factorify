/**
 * How an agent is set, and what an arm makes of it: which instance answers, with which model and settings.
 * Plain data and pure rules, for the control plane and a browser too.
 */
import { type ReasoningLevel, ReasoningLevelSchema, TurnSettingsSchema, type TurnSettings } from "@factorify/provider-core/model";
import { Result, Schema, SchemaTransformation, Struct } from "effect";
import { type AgentChoice, AgentChoiceSchema, type AgentThread } from "./protocol";

/** What a worker registers for an instance it can ask, and a step that asks it needs. */
export const agentCapability = (instanceId: string): string => `agent:${instanceId}`;

/** The instance that answers when nothing names another. */
export const DEFAULT_INSTANCE = "claude";

const Settings = Schema.Struct({
  /** A provider set up under Providers, by its id: its own login, address and default model. */
  instanceId: Schema.optionalKey(Schema.NonEmptyString),
  model: Schema.optionalKey(Schema.NonEmptyString),
  /** How much it thinks, on a scale that all providers share. */
  reasoning: Schema.optionalKey(ReasoningLevelSchema),
  /** Settings the model declares, by their ids. */
  options: Schema.optionalKey(TurnSettingsSchema),
  /** Said at the start of every conversation with the agent. */
  instructions: Schema.optionalKey(Schema.String),
});

const T3_NEEDS = 'an agent with type "t3" needs an instanceId, which is a provider instance of T3 Code, and a model';
const ofT3 = Schema.NonEmptyString.pipe(Schema.annotateKey({ messageMissingKey: T3_NEEDS }));
/** An agent that T3 Code runs. `instanceId` is then one of T3's own provider instances, such as "codex". */
const T3Settings = Schema.Struct({ ...Settings.fields, type: Schema.Literal("t3"), instanceId: ofT3, model: ofT3 });

/** The same as Factorify names it everywhere: its own instance "t3", and a model that says which of T3's instances has it. */
const inT3 = ({ instanceId, model }: { readonly instanceId: string; readonly model: string }) => ({ instanceId: "t3", model: `${instanceId}/${model}` });

export const settled = (settings: typeof Settings.Type | typeof T3Settings.Type): typeof Settings.Type => {
  if (!("type" in settings)) return settings;
  const { type: _, ...rest } = settings;
  return { ...rest, ...inT3(rest) };
};

const OwnSettings = Schema.Struct({ ...Settings.fields, type: Schema.optionalKey(Schema.Never) });

/** How an agent is set: by its definition, and by an arm that changes it. `type: "t3"` is only a way to write it. */
export const AgentSettings = Schema.Union([T3Settings, OwnSettings]).pipe(
  Schema.decodeTo(Settings, SchemaTransformation.transform({ decode: settled, encode: (settings) => settings })),
);
export type AgentSettings = typeof AgentSettings.Type;
/** The settings as an author writes them. A name for the two, or a type error would spell them out. */
export type WrittenSettings = typeof OwnSettings.Encoded | typeof T3Settings.Encoded;

/** An agent with a name, which an arm can set differently. */
export interface NamedAgent<Name extends string = string> extends AgentSettings {
  readonly name: Name;
}
/** An agent as a factory lists it. */
export const AgentSchema = Schema.Struct({
  name: Schema.NonEmptyString,
  ...Settings.fields,
  /** The names of the tools it has, whatever the arm. */
  tools: Schema.optionalKey(Schema.Array(Schema.String)),
});

interface Asked<A> {
  readonly thread?: undefined;
  readonly agent?: A | undefined;
  readonly reasoning?: ReasoningLevel | undefined;
  readonly options?: TurnSettings | undefined;
}

/**
 * Whom to ask: a conversation to carry on, which keeps its agent, or else an agent, an instance, one that
 * T3 Code runs, or none of these.
 */
export type Whom<A extends NamedAgent = NamedAgent> =
  | {
      readonly thread: AgentThread;
      readonly agent?: undefined;
      readonly type?: undefined;
      readonly instanceId?: undefined;
      readonly model?: undefined;
      readonly reasoning?: undefined;
      readonly options?: undefined;
    }
  | (Asked<A> & { readonly type?: undefined; readonly instanceId?: string | undefined; readonly model?: string | undefined })
  | (Asked<A> & { readonly type: "t3"; readonly instanceId: string; readonly model: string });

type Layer = { readonly [K in keyof AgentSettings]?: AgentSettings[K] | undefined };
type Setup = Layer & { readonly instanceId: string };

/**
 * Each setting on its own, from the higher layer when it has it. A model belongs to its instance and options
 * to their model, so naming another leaves those of the lower layer behind.
 */
const over = (below: Setup, above: Layer): Setup => {
  const instanceId = above.instanceId ?? below.instanceId;
  const sameInstance = instanceId === below.instanceId;
  const model = above.model ?? (sameInstance ? below.model : undefined);
  return {
    instanceId,
    model,
    reasoning: above.reasoning ?? below.reasoning,
    options: { ...(sameInstance && model === below.model ? below.options : {}), ...above.options },
    instructions: above.instructions ?? below.instructions,
  };
};

const ArmAgents = Schema.Struct({
  provider: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  reasoning: Schema.optionalKey(ReasoningLevelSchema),
  agents: Schema.optionalKey(Schema.Record(Schema.String, AgentSettings)),
});
const decodeArm = Schema.decodeUnknownResult(ArmAgents, { onExcessProperty: "error" });

/** The settings for agents in an arm, whose other settings are the workflow's own. Fails with why they cannot be read. */
export const readArm = (arm: Schema.JsonObject): Result.Result<typeof ArmAgents.Type, string> =>
  Result.mapError(decodeArm(Struct.pick(arm, ["provider", "model", "reasoning", "agents"])), ({ message }) => `The arm's settings for agents cannot be used: ${message}`);

/** Only what says who answers and how, without the settings that nothing set. */
export const choiceOf = ({ agent, instanceId, model, reasoning, options = {} }: Setup & { readonly agent?: string | undefined }): AgentChoice => ({
  ...(agent === undefined ? {} : { agent }),
  instanceId,
  ...(model === undefined ? {} : { model }),
  ...(reasoning === undefined ? {} : { reasoning }),
  ...(Object.keys(options).length === 0 ? {} : { options }),
});

interface Chosen {
  readonly choice: AgentChoice;
  readonly instructions?: string | undefined;
}

/**
 * The step's own options decide first, then what the arm sets for the agent, the agent, the arm's own
 * settings, and the default.
 */
export const choose = (arm: Schema.JsonObject, whom: Whom): Result.Result<Chosen, string> => {
  if (whom.thread) return Result.succeed({ choice: choiceOf(whom.thread) });
  return readArm(arm).pipe(
    Result.map(({ provider, model, reasoning, agents: replacements = {} }) => {
      const { agent } = whom;
      const layers: ReadonlyArray<Layer> = [
        // A blank setting is one that is not set.
        { instanceId: provider?.trim() || undefined, model: model?.trim() || undefined, reasoning },
        agent ?? {},
        (agent && replacements[agent.name]) ?? {},
        whom.type === "t3" ? { ...whom, ...inT3(whom) } : whom,
      ];
      const setup = layers.reduce<Setup>(over, { instanceId: DEFAULT_INSTANCE });
      return { choice: choiceOf({ ...setup, agent: agent?.name }), instructions: setup.instructions };
    }),
  );
};

const sameChoice = Schema.toEquivalence(AgentChoiceSchema);

/**
 * Who answers for each of a factory's agents that this arm changes. A factory without named agents has one,
 * which the arm's own provider, model and reasoning set. Fails when the arm names an agent the factory lacks.
 */
export const choicesSetBy = (arm: Schema.JsonObject, agents: ReadonlyArray<NamedAgent>): Result.Result<ReadonlyArray<AgentChoice>, string> =>
  Result.gen(function* () {
    const { agents: replacements = {} } = yield* readArm(arm);
    const unknown = Object.keys(replacements).filter((name) => !agents.some((agent) => agent.name === name));
    if (unknown.length > 0) {
      const known = agents.map(({ name }) => name).join(", ") || "none";
      return yield* Result.fail(`The arm sets "${unknown.join('", "')}", which the factory does not declare. Its agents: ${known}`);
    }
    const choices: Array<AgentChoice> = [];
    for (const whom of agents.length > 0 ? agents.map((agent) => ({ agent })) : [{}]) {
      const { choice } = yield* choose(arm, whom);
      const { choice: before } = yield* choose({}, whom);
      if (!sameChoice(choice, before)) choices.push(choice);
    }
    return choices;
  });
