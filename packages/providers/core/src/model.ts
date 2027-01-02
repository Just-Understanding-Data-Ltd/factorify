/**
 * The models a provider offers, the settings each one takes, and what is left of the limits on their
 * use. A setting belongs to its model, as in T3 Code (https://github.com/pingdotgg/t3code): two models
 * of one provider may take different ones. Plain data and pure checks, for the control plane and a
 * browser too.
 */
import { Effect, Schema } from "effect";
import { chosenModel, type TurnFailure } from "./turn-failure";
import { turnFailure } from "./failure";

export * from "./usage";

export const REASONING_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const ReasoningLevelSchema = Schema.Literals(REASONING_LEVELS);
export type ReasoningLevel = typeof ReasoningLevelSchema.Type;

const Described = { id: Schema.String, label: Schema.String, description: Schema.optionalKey(Schema.String) };

export const OptionChoiceSchema = Schema.Struct({ ...Described, isDefault: Schema.optionalKey(Schema.Boolean) });
/**
 * One setting of a model. There is no kind for an agent's permission or approval mode: a provider
 * decides that itself, and nobody may choose it.
 */
export const OptionDescriptorSchema = Schema.Union([
  Schema.Struct({
    ...Described,
    type: Schema.Literal("select"),
    options: Schema.Array(OptionChoiceSchema),
    /** How much the model thinks. Agents name it differently, and a turn's `reasoning` sets it. */
    role: Schema.optionalKey(Schema.Literal("reasoning")),
  }),
  Schema.Struct({ ...Described, type: Schema.Literal("boolean"), currentValue: Schema.optionalKey(Schema.Boolean) }),
]);
export type OptionDescriptor = typeof OptionDescriptorSchema.Type;

export const ProviderModelSchema = Schema.Struct({
  /** What a turn names it by. */
  id: Schema.String,
  label: Schema.String,
  /** Other names for the same model. */
  aliases: Schema.optionalKey(Schema.Array(Schema.String)),
  isDefault: Schema.optionalKey(Schema.Boolean),
  /** Absent when the agent does not say: its provider's fallback applies. Empty when there are none. */
  options: Schema.optionalKey(Schema.Array(OptionDescriptorSchema)),
});
export type ProviderModel = typeof ProviderModelSchema.Type;

/** What is left of one limit of a subscription, as its agent says. */
export const ProviderLimitSchema = Schema.Struct({
  /** By how long it lasts, as a person would: "5 hours", "Weekly". */
  name: Schema.String,
  /** The models that use it up; absent when all of them do. */
  models: Schema.optionalKey(
    Schema.Struct({
      /** As the agent calls them: "Opus", "Claude and GPT". */
      label: Schema.String,
      /** One of them begins a word of such a model's id. */
      words: Schema.Array(Schema.String),
      /** A turn that names no model uses one of them, for an agent that does not say which. */
      isUsual: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  /** From one start to the next: up to a year. */
  periodMinutes: Schema.Finite.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: 366 * 24 * 60 }))),
  remainingPct: Schema.Finite.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 100 }))),
  /** When it starts again, as an ISO time. Absent when the agent gives none, as for a limit nothing has used. */
  resetsAt: Schema.optionalKey(Schema.String),
});
export type ProviderLimit = typeof ProviderLimitSchema.Type;

/** Settings by the id of their descriptor. */
export const TurnSettingsSchema = Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Boolean]));
export type TurnSettings = typeof TurnSettingsSchema.Type;

/** What a turn asks for beyond its model. */
export interface WantedSettings {
  readonly reasoning?: ReasoningLevel | undefined;
  readonly options?: TurnSettings | undefined;
}

export const reasoningOption = (
  id: string,
  label: string,
  levels: ReadonlyArray<{ readonly id: string; readonly description?: string | undefined }>,
  defaultLevel?: string | null,
): OptionDescriptor => ({
  id,
  label,
  type: "select",
  role: "reasoning",
  options: levels.map((level) => ({
    id: level.id,
    label: level.id,
    ...(level.description ? { description: level.description } : {}),
    ...(level.id === defaultLevel ? { isDefault: true } : {}),
  })),
});

const refuse = (message: string) => turnFailure("unsupported", message);
const named = (ids: ReadonlyArray<string>) => ids.join(", ") || "none";

/** The settings a turn gets, by their descriptors' ids, or why its model does not take what was asked. */
export const checkSettings = (
  subject: string,
  offered: ReadonlyArray<OptionDescriptor>,
  { reasoning, options = {} }: WantedSettings,
): Effect.Effect<TurnSettings, TurnFailure> =>
  Effect.gen(function* () {
    for (const [id, value] of Object.entries(options)) {
      const descriptor = offered.find((option) => option.id === id);
      if (descriptor === undefined) return yield* refuse(`${subject} has no option "${id}". It has: ${named(offered.map((option) => option.id))}`);
      const accepted = descriptor.type === "boolean" ? ["true", "false"] : descriptor.options.map((choice) => choice.id);
      const fits = descriptor.type === "boolean" ? typeof value === "boolean" : typeof value === "string" && accepted.includes(value);
      if (!fits) return yield* refuse(`${subject} does not take ${JSON.stringify(value)} for "${id}". It takes: ${named(accepted)}`);
    }
    if (reasoning === undefined) return options;
    const control = offered.flatMap((option) => (option.type === "select" && option.role === "reasoning" ? [option] : []))[0];
    // Some agents call no reasoning at all "off".
    const level = control?.options.find(({ id }) => id === reasoning || (reasoning === "none" && id === "off"))?.id;
    if (control === undefined) return yield* refuse(`${subject} does not let its reasoning be set`);
    if (level === undefined) {
      return yield* refuse(`${subject} does not take the reasoning level "${reasoning}". It takes: ${named(control.options.map(({ id }) => id))}`);
    }
    if (Object.hasOwn(options, control.id) && options[control.id] !== level) {
      return yield* refuse(`The reasoning level "${reasoning}" and the option "${control.id}" say different things`);
    }
    return { ...options, [control.id]: level };
  });

export const wantsSettings = ({ reasoning, options }: WantedSettings): boolean =>
  reasoning !== undefined || Object.keys(options ?? {}).length > 0;

/** The listed model that a name means; the provider's default when there is no name. */
export const findModel = (models: ReadonlyArray<ProviderModel>, model: string | undefined): ProviderModel | undefined =>
  models.find(({ id, aliases, isDefault }) => (model === undefined ? isDefault === true : id === model || aliases?.includes(model) === true));

/** How a model is also written: "codex:" before its name. */
const PROVIDER_PREFIX = /^[\w-]+:/;

/** Each word with a mark before it, which finds "opus" and "Opus 9" in "claude-opus-9", but not in "octopus". */
const marked = (name: string): string => (name.toLowerCase().match(/[a-z0-9]+/g) ?? []).map((word) => `-${word}`).join("");

/** Whether a turn with this model uses the limit up. `offered` is what the provider lists, by which a model may have more names. */
export const countsTowards = ({ models }: ProviderLimit, model: string | undefined, offered: ReadonlyArray<ProviderModel>): boolean => {
  if (models === undefined) return true;
  const wanted = chosenModel(model ?? "", PROVIDER_PREFIX);
  const found = findModel(offered, wanted);
  const names = [wanted, found?.id, ...(found?.aliases ?? [])].flatMap((name) => (name === undefined ? [] : [marked(name)]));
  if (names.length === 0) return models.isUsual === true;
  return models.words.map(marked).some((word) => word !== "" && names.some((name) => name.includes(word)));
};

/**
 * Check a turn against its own model. A turn with no settings asks for no list. A model that is not
 * listed runs without settings, so that a new one is never held back; with settings it needs the
 * provider's fallback, because most agents quietly change or drop a setting that does not fit.
 */
export const settingsFor = (
  agent: {
    readonly displayName: string;
    readonly models: Effect.Effect<ReadonlyArray<ProviderModel>, TurnFailure>;
    readonly fallbackOptions?: ReadonlyArray<OptionDescriptor> | undefined;
  },
  model: string | undefined,
  wanted: WantedSettings,
): Effect.Effect<TurnSettings, TurnFailure> =>
  Effect.gen(function* () {
    if (!wantsSettings(wanted)) return {};
    const { displayName, fallbackOptions } = agent;
    const listed = yield* Effect.result(agent.models);
    const models = listed._tag === "Success" ? listed.success : [];
    const found = findModel(models, model);
    const offered = found?.options ?? fallbackOptions;
    const subject = `${displayName}'s model "${model ?? found?.id ?? "default"}"`;
    if (offered !== undefined) return yield* checkSettings(subject, offered, wanted);
    if (listed._tag === "Failure") return yield* listed.failure;
    if (model === undefined) return yield* refuse(`${displayName} does not say which model it uses by default: name one to choose its settings`);
    return yield* refuse(
      `${displayName} does not say which settings "${model}" takes: run it without any, or choose one of: ${named(models.map(({ id }) => id))}`,
    );
  });
