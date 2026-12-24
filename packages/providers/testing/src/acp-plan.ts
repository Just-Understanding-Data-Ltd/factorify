/** What a test has the fake agent of fake-acp.ts do. Node loads this for each fake, so it takes no more of Effect than Schema. */
import type * as acp from "@agentclientprotocol/sdk";
import * as Schema from "effect/Schema";

const Failure = Schema.Struct({ code: Schema.Number, message: Schema.String, data: Schema.optionalKey(Schema.Json) });

/** A session setting, as the protocol has it. */
const Setting = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  category: Schema.optionalKey(Schema.String),
  type: Schema.String,
  currentValue: Schema.Union([Schema.String, Schema.Boolean]),
  options: Schema.optionalKey(Schema.Array(Schema.Struct({ value: Schema.String, name: Schema.String }))),
});
export type Setting = typeof Setting.Type;

const WrittenPlan = Schema.Struct({
  protocolVersion: Schema.Number,
  capabilities: Schema.JsonObject,
  /** Settings a session has whatever its model. */
  settings: Schema.Array(Setting),
  /** What session/new, load and resume answer besides the id and the settings. */
  session: Schema.JsonObject,
  /** Its models, each with the settings a session has while that one is chosen. The first is the default. */
  models: Schema.Record(Schema.String, Schema.Array(Setting)),
  /** Answers a changed setting with nothing, as some agents do. */
  terse: Schema.Boolean,
  /** Says it changed a setting and keeps the old value. */
  stubborn: Schema.Boolean,
  /** What it does before it answers a request that opens a conversation. */
  opening: Schema.optionalKey(Failure),
  /** Opens a conversation only after "authenticate". */
  wantsAuthentication: Schema.Boolean,
  /** Sent as session/update before it asks anything of its client. */
  firstUpdates: Schema.Array(Schema.JsonObject),
  /** Sent as session/update while it works on the prompt. */
  updates: Schema.Array(Schema.JsonObject),
  /** What it asks of its client before it answers. */
  asks: Schema.Array(Schema.Struct({ method: Schema.String, params: Schema.JsonObject })),
  /** How it words a request for leave to call a tool of a server that its conversation was opened with. */
  toolAsk: Schema.Struct({ toolCall: Schema.JsonObject, _meta: Schema.optionalKey(Schema.JsonObject) }),
  garbled: Schema.Boolean,
  /** How the prompt ends: a stop reason, an error, a crash or never. */
  ends: Schema.Union([
    Schema.Struct({ stopReason: Schema.String }),
    Schema.Struct({ error: Failure }),
    Schema.Struct({ exitCode: Schema.Number, stderr: Schema.String }),
    Schema.Literals(["never", "when cancelled"]),
  ]),
});
/** A plan as the fake reads it: any JSON, for an agent that does not keep to the protocol. */
export type WrittenPlan = typeof WrittenPlan.Type;
export const decodePlan = Schema.decodeSync(Schema.fromJsonString(WrittenPlan));

type Asked = acp.ClientRequestParamsByMethod;
interface InProtocol {
  readonly capabilities: acp.AgentCapabilities;
  readonly settings: ReadonlyArray<acp.SessionConfigOption>;
  readonly session: Partial<acp.NewSessionResponse>;
  readonly models: Readonly<Record<string, ReadonlyArray<acp.SessionConfigOption>>>;
  readonly firstUpdates: ReadonlyArray<acp.SessionUpdate>;
  readonly updates: ReadonlyArray<acp.SessionUpdate>;
  readonly asks: ReadonlyArray<{ readonly [M in keyof Asked]: { readonly method: M; readonly params: Omit<Asked[M], "sessionId"> } }[keyof Asked]>;
  readonly toolAsk: { readonly toolCall: Omit<acp.ToolCallUpdate, "toolCallId">; readonly _meta?: Schema.JsonObject };
  readonly ends: Exclude<WrittenPlan["ends"], { readonly stopReason: string }> | acp.PromptResponse;
}
/** A plan for an agent that keeps to the protocol, in the types of its SDK. */
export type AcpPlan = Omit<WrittenPlan, keyof InProtocol> & InProtocol;

/** A server of tools, as a client names it when it opens a conversation. */
const SessionServer = Schema.Struct({
  type: Schema.Literal("http"),
  name: Schema.String,
  url: Schema.String,
  headers: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })),
});
export type SessionServer = typeof SessionServer.Type;

export const decodeMessage = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])),
      method: Schema.optionalKey(Schema.String),
      params: Schema.optionalKey(
        Schema.Struct({
          sessionId: Schema.optionalKey(Schema.String),
          configId: Schema.optionalKey(Schema.String),
          value: Schema.optionalKey(Schema.Union([Schema.String, Schema.Boolean])),
          mcpServers: Schema.optionalKey(Schema.Array(SessionServer)),
          prompt: Schema.optionalKey(Schema.Array(Schema.Struct({ text: Schema.String }))),
        }),
      ),
      /** Its client's answer to a request for leave. */
      result: Schema.optionalKey(Schema.Struct({ outcome: Schema.optionalKey(Schema.Struct({ optionId: Schema.optionalKey(Schema.String) })) })),
    }),
  ),
);
