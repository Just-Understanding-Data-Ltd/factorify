/**
 * What a turn reads of the Agent Client Protocol (version 1, https://agentclientprotocol.com). The
 * protocol's types are those of its SDK, and only its types are used: its connection answers an agent's
 * log lines with errors and drops a message with one odd field. Agents add fields and kinds of their
 * own, so everything a turn can do without is optional here.
 */
import type * as acp from "@agentclientprotocol/sdk";
import { lenient } from "@tx-agent-kit/provider-core";
import { Option, Schema } from "effect";

export const PROTOCOL_VERSION = 1 satisfies typeof acp.PROTOCOL_VERSION;
export const AUTH_REQUIRED = -32000;
export const METHOD_NOT_FOUND = -32601;

/** Some fields of a type, or of any of its variants. A name the protocol does not have fails the type check. */
type Reads<T> = { readonly [K in T extends T ? keyof T : never]?: Schema.Top };

const text = lenient(Schema.String);
const number = lenient(Schema.Number);

const RpcId = Schema.Union([Schema.String, Schema.Number]);
export type RpcId = typeof RpcId.Type;

const RpcErrorSchema = Schema.Struct({ code: Schema.Number, message: Schema.String, data: Schema.optionalKey(Schema.Json) } satisfies Reads<acp.ErrorResponse>);
export type RpcError = typeof RpcErrorSchema.Type;

export const decodeMessage = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      id: lenient(RpcId),
      method: text,
      params: Schema.optionalKey(Schema.Json),
      result: Schema.optionalKey(Schema.Json),
      error: lenient(RpcErrorSchema),
    } satisfies Reads<acp.AnyMessage>),
  ),
);

export const decodeInitialized = Schema.decodeUnknownOption(
  Schema.Struct({
    protocolVersion: Schema.Number,
    agentCapabilities: lenient(
      Schema.Struct({
        loadSession: lenient(Schema.Boolean),
        promptCapabilities: lenient(Schema.Struct({ image: lenient(Schema.Boolean) } satisfies Reads<acp.PromptCapabilities>)),
        sessionCapabilities: lenient(Schema.Struct({ resume: lenient(Schema.JsonObject) } satisfies Reads<acp.SessionCapabilities>)),
      } satisfies Reads<acp.AgentCapabilities>),
    ),
  } satisfies Reads<acp.InitializeResponse>),
);

const ConfigChoice = Schema.Struct({ value: Schema.String, name: text, description: text } satisfies Reads<acp.SessionConfigSelectOption>);
export type ConfigChoice = typeof ConfigChoice.Type;
const ConfigGroup = Schema.Struct({ options: Schema.Array(ConfigChoice) } satisfies Reads<acp.SessionConfigSelectGroup>);

const ConfigOption = Schema.Struct({
  id: Schema.String,
  name: text,
  description: text,
  category: text,
  type: text,
  currentValue: lenient(Schema.Union([Schema.String, Schema.Boolean])),
  options: lenient(Schema.Array(Schema.Union([ConfigChoice, ConfigGroup]))),
} satisfies Reads<acp.SessionConfigOption>);
export type ConfigOption = typeof ConfigOption.Type;
const decodeConfigOption = Schema.decodeUnknownOption(ConfigOption);

const sessionState = {
  configOptions: lenient(Schema.Array(Schema.Json)),
  modes: lenient(
    Schema.Struct({
      currentModeId: Schema.String,
      availableModes: Schema.Array(Schema.Struct({ id: Schema.String } satisfies Reads<acp.SessionMode>)),
    } satisfies Reads<acp.SessionModeState>),
  ),
} satisfies Reads<acp.ResumeSessionResponse>;
const OpenedSession = Schema.Struct(sessionState);
export type OpenedSession = typeof OpenedSession.Type;
/** Read one by one: a setting of some later kind must not hide the others. */
export const configOptionsOf = ({ configOptions = [] }: OpenedSession): ReadonlyArray<ConfigOption> =>
  configOptions.flatMap((option) => Option.toArray(decodeConfigOption(option)));
const decodeOpened = Schema.decodeUnknownOption(OpenedSession);
/** What session/load, session/resume and session/set_config_option answer. Some agents answer nothing. */
export const openedSession = (answer: Schema.Json): OpenedSession => Option.getOrElse(decodeOpened(answer), () => ({}));
export const decodeCreated = Schema.decodeUnknownOption(Schema.Struct({ sessionId: Schema.String, ...sessionState } satisfies Reads<acp.NewSessionResponse>));

export const decodePromptEnd = Schema.decodeUnknownOption(Schema.Struct({ stopReason: Schema.String } satisfies Reads<acp.PromptResponse>));

const TextContent = Schema.Struct({ type: text, text: text } satisfies Reads<acp.ContentBlock>);

/** An update repeats only what changed. A kind the protocol does not have is kept, so that it is never judged as another. */
const toolCall = {
  toolCallId: text,
  title: text,
  kind: text,
  status: text,
  content: lenient(Schema.Array(Schema.Struct({ type: text, content: lenient(TextContent), path: text } satisfies Reads<acp.ToolCallContent>))),
  locations: lenient(Schema.Array(Schema.Struct({ path: Schema.String } satisfies Reads<acp.ToolCallLocation>))),
  rawInput: lenient(Schema.Json),
} satisfies Reads<acp.ToolCallUpdate>;
const ToolCall = Schema.Struct(toolCall);
export type ToolCall = typeof ToolCall.Type;

type Kinds = ReadonlyArray<acp.SessionUpdate["sessionUpdate"]>;
const Chunk = Schema.Struct({
  sessionUpdate: Schema.Literals(["agent_message_chunk", "agent_thought_chunk"] satisfies Kinds),
  messageId: text,
  content: TextContent,
} satisfies Reads<acp.SessionUpdate>);
export type Chunk = typeof Chunk.Type;
const Usage = Schema.Struct({
  sessionUpdate: Schema.Literals(["usage_update"] satisfies Kinds),
  used: number,
  size: number,
  cost: lenient(Schema.Struct({ amount: Schema.Number, currency: Schema.String } satisfies Reads<acp.Cost>)),
} satisfies Reads<acp.SessionUpdate>);
export type Usage = typeof Usage.Type;
const Update = Schema.Union([Chunk, Usage, Schema.Struct({ sessionUpdate: Schema.Literals(["tool_call", "tool_call_update"] satisfies Kinds), ...toolCall })]);
/** A session/update of a kind that says something about the turn. */
export const decodeUpdate = Schema.decodeUnknownOption(Schema.Struct({ sessionId: Schema.String, update: Update } satisfies Reads<acp.SessionNotification>));

export const decodePermission = Schema.decodeUnknownOption(
  Schema.Struct({
    toolCall: ToolCall,
    options: Schema.Array(Schema.Struct({ optionId: Schema.String, kind: Schema.String } satisfies Reads<acp.PermissionOption>)),
  } satisfies Reads<acp.RequestPermissionRequest>),
);
