/**
 * The parts of the Agent Client Protocol (version 1, https://agentclientprotocol.com) a turn needs.
 * Agents add fields and kinds of their own, so everything a turn can do without is optional.
 */
import { Effect, Option, Schema } from "effect";

/** An optional field that counts as absent when an agent sends something else in it. */
const lenient = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
  Schema.optionalKey(schema.pipe(Schema.catchDecoding(() => Effect.succeedNone)));

export const PROTOCOL_VERSION = 1;
export const AUTH_REQUIRED = -32000;
export const METHOD_NOT_FOUND = -32601;

const RpcId = Schema.Union([Schema.String, Schema.Number]);
export type RpcId = typeof RpcId.Type;

const RpcErrorSchema = Schema.Struct({ code: Schema.Number, message: Schema.String, data: Schema.optionalKey(Schema.Json) });
export type RpcError = typeof RpcErrorSchema.Type;

const RpcMessage = Schema.Struct({
  id: lenient(RpcId),
  method: lenient(Schema.String),
  params: Schema.optionalKey(Schema.Json),
  result: Schema.optionalKey(Schema.Json),
  error: lenient(RpcErrorSchema),
});
export const decodeMessage = Schema.decodeOption(Schema.fromJsonString(RpcMessage));

export const decodeInitialized = Schema.decodeUnknownOption(
  Schema.Struct({
    protocolVersion: Schema.Number,
    agentCapabilities: lenient(
      Schema.Struct({
        loadSession: lenient(Schema.Boolean),
        promptCapabilities: lenient(Schema.Struct({ image: lenient(Schema.Boolean) })),
        sessionCapabilities: lenient(Schema.Struct({ resume: lenient(Schema.JsonObject) })),
      }),
    ),
  }),
);

const ConfigChoice = Schema.Struct({ value: Schema.String, name: lenient(Schema.String), description: lenient(Schema.String) });
export type ConfigChoice = typeof ConfigChoice.Type;

const ConfigOption = Schema.Struct({
  id: Schema.String,
  name: lenient(Schema.String),
  description: lenient(Schema.String),
  category: lenient(Schema.String),
  type: lenient(Schema.String),
  currentValue: lenient(Schema.Union([Schema.String, Schema.Boolean])),
  /** Choices, or groups of them. */
  options: lenient(Schema.Array(Schema.Union([ConfigChoice, Schema.Struct({ options: Schema.Array(ConfigChoice) })]))),
});
export type ConfigOption = typeof ConfigOption.Type;
const decodeConfigOption = Schema.decodeUnknownOption(ConfigOption);

const SessionState = {
  configOptions: lenient(Schema.Array(Schema.Json)),
  modes: lenient(
    Schema.Struct({
      currentModeId: Schema.String,
      availableModes: Schema.Array(Schema.Struct({ id: Schema.String })),
    }),
  ),
};
const OpenedSession = Schema.Struct(SessionState);
export type OpenedSession = typeof OpenedSession.Type;
/** Read one by one: a setting of some later kind must not hide the others. */
export const configOptionsOf = ({ configOptions = [] }: OpenedSession): ReadonlyArray<ConfigOption> =>
  configOptions.flatMap((option) => Option.toArray(decodeConfigOption(option)));
/** What session/load, session/resume and session/set_config_option answer. */
export const decodeOpened = Schema.decodeUnknownOption(OpenedSession);
/** What session/new answers. */
export const decodeCreated = Schema.decodeUnknownOption(Schema.Struct({ sessionId: Schema.String, ...SessionState }));

export const decodePromptEnd = Schema.decodeUnknownOption(Schema.Struct({ stopReason: Schema.String }));

const TextContent = Schema.Struct({ type: lenient(Schema.String), text: lenient(Schema.String) });

/** A tool call. An update repeats only what changed. */
const ToolCall = Schema.Struct({
  toolCallId: lenient(Schema.String),
  title: lenient(Schema.String),
  kind: lenient(Schema.String),
  status: lenient(Schema.String),
  content: lenient(Schema.Array(Schema.Struct({ type: lenient(Schema.String), content: lenient(TextContent), path: lenient(Schema.String) }))),
  locations: lenient(Schema.Array(Schema.Struct({ path: Schema.String }))),
  rawInput: lenient(Schema.Json),
});
export type ToolCall = typeof ToolCall.Type;

export const decodeToolCall = Schema.decodeUnknownOption(ToolCall);

/** A session/update. Its `update` is read again as the kind it says it is. */
export const decodeUpdate = Schema.decodeUnknownOption(Schema.Struct({ sessionId: Schema.String, update: Schema.JsonObject }));
export const decodeChunk = Schema.decodeUnknownOption(Schema.Struct({ messageId: lenient(Schema.String), content: TextContent }));
export const decodeUsage = Schema.decodeUnknownOption(
  Schema.Struct({
    used: lenient(Schema.Number),
    size: lenient(Schema.Number),
    cost: lenient(Schema.Struct({ amount: Schema.Number, currency: Schema.String })),
  }),
);

export const decodePermission = Schema.decodeUnknownOption(
  Schema.Struct({
    toolCall: ToolCall,
    options: Schema.Array(Schema.Struct({ optionId: Schema.String, kind: Schema.String })),
  }),
);
