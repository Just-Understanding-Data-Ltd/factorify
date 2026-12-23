import { REASONING_LEVELS } from "@factorify/provider-core/model";
import { Option, Schema } from "effect";

export const FactoryPayloadFieldSchema = Schema.Struct({
  key: Schema.String,
  label: Schema.String,
  type: Schema.Literals(["string", "number", "boolean", "enum"]),
  options: Schema.optional(Schema.Array(Schema.String)),
  defaultValue: Schema.optional(Schema.Union([Schema.String, Schema.Number, Schema.Boolean])),
  description: Schema.optional(Schema.String),
});
export type FactoryPayloadField = typeof FactoryPayloadFieldSchema.Type;

const decodeArmConfig = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject));

/** What every arm can set about its agents, whatever its factory makes. Left blank, the agent's own setting counts. */
const AGENT_FIELDS: ReadonlyArray<FactoryPayloadField> = [
  { key: "provider", label: "Provider", type: "string", description: "A provider, by its id" },
  { key: "model", label: "Model", type: "string", description: "A model of that provider" },
  { key: "reasoning", label: "Reasoning Effort", type: "enum", options: REASONING_LEVELS },
];

/** What an arm's config says about the arm itself rather than about how its runs are done. */
export const ARM_MARK_KEYS: ReadonlySet<string> = new Set(["role", "version", "configHash", "windowSize", "minShareFloor", "createdBy"]);

const humanizeKey = (key: string): string =>
  key
    .replace(/([A-Z])/g, " $1")
    .replace(/[_-]+/g, " ")
    .replace(/^./, (c) => c.toUpperCase())
    .trim();

/** What a new arm of a factory can set: the settings for its agents, and every text, number or yes/no that its arms have already. */
export const inferPayloadFields = (armConfigsJson: ReadonlyArray<string>): ReadonlyArray<FactoryPayloadField> => {
  const byKey = new Map(AGENT_FIELDS.map((field) => [field.key, field]));
  for (const configJson of armConfigsJson) {
    // A config that is not an object sets nothing.
    for (const [key, value] of Object.entries(Option.getOrElse(decodeArmConfig(configJson), () => ({})))) {
      if (ARM_MARK_KEYS.has(key) || byKey.has(key) || typeof value === "object") continue;
      const type = typeof value === "string" ? "string" : typeof value === "number" ? "number" : "boolean";
      byKey.set(key, { key, label: humanizeKey(key), type, defaultValue: value });
    }
  }
  return [...byKey.values()];
};
