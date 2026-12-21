import { Schema } from "effect";

export const FactoryPayloadFieldTypeSchema = Schema.Literals([
  "string",
  "number",
  "boolean",
  "enum",
]);
export type FactoryPayloadFieldType = typeof FactoryPayloadFieldTypeSchema.Type;

export const FactoryPayloadScalarSchema = Schema.Union([
  Schema.String,
  Schema.Number,
  Schema.Boolean,
]);
export type FactoryPayloadScalar = typeof FactoryPayloadScalarSchema.Type;

export const FactoryPayloadFieldSchema = Schema.Struct({
  key: Schema.String,
  label: Schema.String,
  type: FactoryPayloadFieldTypeSchema,
  options: Schema.optional(Schema.Array(Schema.String)),
  defaultValue: Schema.optional(FactoryPayloadScalarSchema),
  description: Schema.optional(Schema.String),
  required: Schema.optional(Schema.Boolean),
});
export type FactoryPayloadField = typeof FactoryPayloadFieldSchema.Type;

const DeclaredFieldsJsonSchema = Schema.fromJsonString(Schema.Array(FactoryPayloadFieldSchema));
const GenericConfigRecordJsonSchema = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Null])),
);

export const defaultPayloadFieldsForOutputType = (outputType: string): ReadonlyArray<FactoryPayloadField> => {
  const base: Array<FactoryPayloadField> = [
    {
      key: "codingProvider",
      label: "Coding Provider",
      type: "enum",
      options: ["claude", "codex", "gemini", "pi"],
      defaultValue: "claude",
      description: "Primary OAuth coding agent provider for this arm",
    },
    {
      key: "model",
      label: "Model Override",
      type: "string",
      defaultValue: "default",
      description: "Optional model identifier or alias",
    },
    {
      key: "temperature",
      label: "Temperature",
      type: "number",
      defaultValue: 0.4,
      description: "Sampling temperature for generation stages",
    },
    {
      key: "hookStyle",
      label: "Hook Style",
      type: "enum",
      options: ["direct-question", "bold-claim", "visual-demo", "story-lead"],
      defaultValue: "direct-question",
      description: "Opening framing pattern",
    },
  ];

  const lower = outputType.toLowerCase();
  if (lower.includes("video")) {
    base.push(
      {
        key: "durationSec",
        label: "Target Duration (sec)",
        type: "number",
        defaultValue: 30,
        description: "Target output runtime in seconds",
      },
      {
        key: "aspectRatio",
        label: "Aspect Ratio",
        type: "enum",
        options: ["9:16", "16:9", "1:1"],
        defaultValue: "9:16",
      },
    );
  } else if (lower.includes("image") || lower.includes("carousel") || lower.includes("slide")) {
    base.push(
      {
        key: "slideCount",
        label: "Slide Count",
        type: "number",
        defaultValue: 5,
      },
      {
        key: "aspectRatio",
        label: "Aspect Ratio",
        type: "enum",
        options: ["4:5", "1:1", "9:16"],
        defaultValue: "4:5",
      },
    );
  } else {
    base.push(
      {
        key: "wordCount",
        label: "Target Words",
        type: "number",
        defaultValue: 600,
      },
      {
        key: "includeSummary",
        label: "Include Summary",
        type: "boolean",
        defaultValue: true,
      },
    );
  }

  return base;
};

const RESERVED_ARM_META_KEYS = new Set([
  "role",
  "version",
  "configHash",
  "windowSize",
  "minShareFloor",
  "createdBy",
]);

const humanizeKey = (key: string): string =>
  key
    .replace(/([A-Z])/g, " $1")
    .replace(/[_-]+/g, " ")
    .replace(/^./, (c) => c.toUpperCase())
    .trim();

export const inferPayloadFieldsForFactory = (params: {
  readonly outputType: string;
  readonly declaredSchemaJson?: string | null;
  readonly existingArmConfigsJson?: ReadonlyArray<string>;
}): ReadonlyArray<FactoryPayloadField> => {
  const byKey = new Map<string, FactoryPayloadField>();

  // 1. Explicitly declared schema on the factory takes precedence
  if (params.declaredSchemaJson && params.declaredSchemaJson.trim().length > 2) {
    try {
      const declared = Schema.decodeUnknownSync(DeclaredFieldsJsonSchema)(params.declaredSchemaJson);
      for (const field of declared) {
        if (field.key.trim().length > 0) {
          byKey.set(field.key, field);
        }
      }
    } catch {
      // Fall back cleanly to inferred defaults
    }
  }

  // 2. Output-type baseline typed fields
  for (const field of defaultPayloadFieldsForOutputType(params.outputType)) {
    if (!byKey.has(field.key)) {
      byKey.set(field.key, field);
    }
  }

  // 3. Discover any additional scalar keys already present on existing arms of this factory
  for (const cfgJson of params.existingArmConfigsJson ?? []) {
    try {
      const parsed = Schema.decodeUnknownSync(GenericConfigRecordJsonSchema)(cfgJson);
      for (const [key, value] of Object.entries(parsed)) {
        if (RESERVED_ARM_META_KEYS.has(key) || byKey.has(key) || value === null) continue;
        if (typeof value === "number") {
          byKey.set(key, { key, label: humanizeKey(key), type: "number", defaultValue: value });
        } else if (typeof value === "boolean") {
          byKey.set(key, { key, label: humanizeKey(key), type: "boolean", defaultValue: value });
        } else if (typeof value === "string") {
          byKey.set(key, { key, label: humanizeKey(key), type: "string", defaultValue: value });
        }
      }
    } catch {
      // Ignore non-flat nested configs cleanly
    }
  }

  return Array.from(byKey.values());
};

export const summarizeArmPayload = (configJson: string, maxParts = 3): string => {
  try {
    const parsed = Schema.decodeUnknownSync(GenericConfigRecordJsonSchema)(configJson);
    const parts: Array<string> = [];
    for (const [k, v] of Object.entries(parsed)) {
      if (RESERVED_ARM_META_KEYS.has(k) || v === null || v === "" || v === "default") continue;
      parts.push(`${k}=${String(v)}`);
      if (parts.length >= maxParts) break;
    }
    return parts.join(" · ");
  } catch {
    return "";
  }
};
