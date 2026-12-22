/**
 * pi's RPC mode, one JSON record a line in both directions. The records are those of pi's own package, of
 * which only the types are used: the program is the one that the user installed.
 */
import type { JsonAgentSessionEvent, RpcCommand, RpcExtensionUIRequest, RpcExtensionUIResponse, RpcResponse } from "@earendil-works/pi-coding-agent";
import { failureLine, lenient, type LineEvents, messageEvent, millicentsOf, type NormalizedStreamEvent, usageEvents } from "@tx-agent-kit/provider-core";
import type { Heard } from "@tx-agent-kit/provider-core/node";
import { Option, Schema } from "effect";

/** Everything pi writes in this mode. */
export type PiRecord = JsonAgentSessionEvent | RpcResponse | RpcExtensionUIRequest;
type Event<T extends JsonAgentSessionEvent["type"]> = Extract<JsonAgentSessionEvent, { type: T }>;
type Answer<T extends RpcCommand["type"]> = Extract<RpcResponse, { command: T; success: true }>;
export type AssistantMessage = Extract<Event<"message_end">["message"], { role: "assistant" }>;
type Block<T> = Extract<AssistantMessage["content"][number], { type: T }>;

/** Some fields of one of pi's types. One that pi does not have, or that can never be what is read, does not compile. */
const partOf =
  <T>() =>
  <F extends Schema.Struct.Fields>(
    fields: F & { readonly [K in keyof F]: K extends keyof T ? ([T[K] & F[K]["Encoded"]] extends [never] ? never : F[K]) : never },
  ) =>
    Schema.Struct<F>(fields);

const Cost = partOf<AssistantMessage["usage"]["cost"]>()({ total: lenient(Schema.Number) });
const Usage = partOf<AssistantMessage["usage"]>()({
  totalTokens: lenient(Schema.Number),
  cacheRead: lenient(Schema.Number),
  reasoning: lenient(Schema.Number),
  cost: lenient(Cost),
});
const Text = partOf<Block<"text">>()({ type: Schema.Literal("text"), text: Schema.String });
const Thinking = partOf<Block<"thinking">>()({ type: Schema.Literal("thinking"), thinking: Schema.String });
const Message = partOf<AssistantMessage>()({
  role: Schema.Literal("assistant"),
  // The last one is for a block of a kind that is not read, so that it does not hide the rest.
  content: lenient(Schema.Array(Schema.Union([Text, Thinking, Schema.Struct({ type: lenient(Schema.String) })]))),
  usage: lenient(Usage),
  stopReason: lenient(Schema.String),
  errorMessage: lenient(Schema.String),
});
const Delta = partOf<Extract<Event<"message_update">["assistantMessageEvent"], { type: "text_delta" | "thinking_delta" }>>()({
  type: Schema.Literals(["text_delta", "thinking_delta"]),
  delta: Schema.String,
});
const Model = partOf<Answer<"get_available_models">["data"]["models"][number]>()({
  id: Schema.String,
  name: lenient(Schema.String),
  provider: Schema.String,
  reasoning: lenient(Schema.Boolean),
  thinkingLevelMap: lenient(Schema.Record(Schema.String, Schema.NullOr(Schema.String))),
});
export type PiModel = typeof Model.Type;

const response = Schema.Literal("response");
const Record = Schema.Union([
  partOf<Event<"message_update">>()({ type: Schema.Literal("message_update"), usage: lenient(Usage), assistantMessageEvent: lenient(Delta) }),
  partOf<Event<"message_end">>()({ type: Schema.Literal("message_end"), message: Message }),
  partOf<Event<"compaction_end">>()({
    type: Schema.Literal("compaction_end"),
    result: lenient(partOf<NonNullable<Event<"compaction_end">["result"]>>()({ usage: lenient(Usage) })),
  }),
  partOf<Event<"agent_settled">>()({ type: Schema.Literal("agent_settled") }),
  partOf<Event<"tool_execution_start">>()({
    type: Schema.Literal("tool_execution_start"),
    toolCallId: Schema.String,
    toolName: Schema.String,
    args: lenient(Schema.Json),
  }),
  partOf<Event<"tool_execution_end">>()({
    type: Schema.Literal("tool_execution_end"),
    toolCallId: Schema.String,
    toolName: Schema.String,
    isError: lenient(Schema.Boolean),
  }),
  partOf<RpcExtensionUIRequest>()({ type: Schema.Literal("extension_ui_request"), id: Schema.String }),
  partOf<Answer<"get_state">>()({
    type: response,
    command: Schema.Literal("get_state"),
    success: Schema.Literal(true),
    data: partOf<Answer<"get_state">["data"]>()({ sessionId: lenient(Schema.String), model: lenient(Model) }),
  }),
  partOf<Answer<"get_available_models">>()({
    type: response,
    command: Schema.Literal("get_available_models"),
    success: Schema.Literal(true),
    data: partOf<Answer<"get_available_models">["data"]>()({ models: Schema.Array(Model) }),
  }),
  partOf<Answer<"prompt">>()({
    type: response,
    command: Schema.Literal("prompt"),
    success: Schema.Literal(true),
    data: lenient(partOf<Answer<"prompt">["data"]>()({ disposition: lenient(Schema.String) })),
  }),
  partOf<Extract<RpcResponse, { success: false }>>()({ type: response, command: Schema.String, success: Schema.Literal(false), error: lenient(Schema.String) }),
]);
const decodeRecord = Schema.decodeUnknownOption(Schema.fromJsonString(Record));

/** A line pi wrote; undefined for one that is not read here. */
export const readRecord = (line: string): typeof Record.Type | undefined => Option.getOrUndefined(decodeRecord(line));

/** What to write to pi for these commands. */
export const commands = (...sent: ReadonlyArray<RpcCommand | RpcExtensionUIResponse>): string => sent.map((command) => `${JSON.stringify(command)}\n`).join("");

const usedIn = (turnId: string, usage: typeof Usage.Type | undefined) =>
  usageEvents(turnId, { total_tokens: usage?.totalTokens ?? 0, cache_read_tokens: usage?.cacheRead ?? 0, thinking_tokens: usage?.reasoning ?? 0 });

const costOf = (usage: typeof Usage.Type | undefined) => (usage?.cost?.total === undefined ? {} : { addedCostMillicents: millicentsOf(usage.cost.total) });

const thinkingEvent = (turnId: string, text: string, append: boolean): NormalizedStreamEvent => ({
  itemId: `${turnId}_think`,
  itemType: "reasoning",
  status: append ? "inProgress" : "completed",
  title: append ? "Reasoning" : text.slice(0, 80).replace(/\s+/g, " "),
  detailText: text,
  appendDelta: append,
});

const STOPPED_SHORT: ReadonlyArray<string> = ["error", "aborted", "length"] satisfies ReadonlyArray<AssistantMessage["stopReason"]>;

/** A message in full. Only this says that the model failed or was cut off. */
const readEnd = ({ content = [], usage, stopReason = "stop", errorMessage }: typeof Message.Type, turnId: string, seq: number): LineEvents => {
  const text = content
    .flatMap((block) => ("text" in block ? [block.text] : []))
    .join("")
    .trim();
  const failure = STOPPED_SHORT.includes(stopReason)
    ? { ...failureLine(turnId, seq, errorMessage ?? `pi stopped before it was done (${stopReason})`), turnFailed: true }
    : undefined;
  return {
    ...(text ? { finalAssistantText: text } : {}),
    ...failure,
    ...costOf(usage),
    events: [
      ...content.flatMap((block) => ("thinking" in block && block.thinking ? [thinkingEvent(turnId, block.thinking, false)] : [])),
      ...(text ? [messageEvent(turnId, text, { done: true })] : []),
      ...(failure?.events ?? []),
      ...usedIn(turnId, usage),
    ],
  };
};

/** Every tool a turn has is one that it was lent. */
const toolEvent = (turnId: string, toolCallId: string, more: Pick<NormalizedStreamEvent, "status" | "title" | "detailText">): Heard => ({
  events: [{ itemId: `${turnId}_tool_${toolCallId}`, itemType: "mcp_tool_call", ...more }],
});

const NOTHING: Heard = { events: [] };

const readResponse = (answer: Extract<typeof Record.Type, { type: "response" }>): Heard => {
  if (!answer.success) {
    // Without its state the turn only lacks the id of its conversation. A prompt that is refused starts nothing.
    return answer.command === "get_state" ? NOTHING : { ...NOTHING, errorMessage: answer.error ?? "pi did not take the prompt", turnFailed: true, isOver: true };
  }
  if (answer.command === "get_state" && answer.data.sessionId) return { ...NOTHING, nativeSessionId: answer.data.sessionId };
  // Something else dealt with the prompt, so no run will settle.
  return answer.command === "prompt" && answer.data?.disposition === "handled" ? { ...NOTHING, isOver: true } : NOTHING;
};

/** What a line that pi wrote says of the turn. */
export const hear = (line: string, turnId: string, seq: number): Heard => {
  const record = readRecord(line);
  switch (record?.type) {
    case "message_update": {
      const { usage, assistantMessageEvent: { type, delta } = {} } = record;
      const used = usedIn(turnId, usage);
      if (!delta) return { events: used };
      if (type === "thinking_delta") return { events: [thinkingEvent(turnId, delta, true), ...used] };
      return { assistantDelta: delta, events: [messageEvent(turnId, delta, { append: true }), ...used] };
    }
    case "message_end":
      return readEnd(record.message, turnId, seq);
    case "compaction_end":
      return { ...NOTHING, ...costOf(record.result?.usage) };
    case "tool_execution_start":
      return toolEvent(turnId, record.toolCallId, { status: "inProgress", title: record.toolName, detailText: JSON.stringify(record.args ?? {}, null, 2) });
    case "tool_execution_end":
      return toolEvent(turnId, record.toolCallId, { status: record.isError ? "failed" : "completed", title: record.toolName, detailText: "" });
    // Not "agent_end": pi may still try again, or make its conversation shorter and go on.
    case "agent_settled":
      return { ...NOTHING, isOver: true };
    // An extension waits for an answer, and nobody is there to give one.
    case "extension_ui_request":
      return { ...NOTHING, reply: commands({ type: "extension_ui_response", id: record.id, cancelled: true }) };
    case "response":
      return readResponse(record);
    default:
      return NOTHING;
  }
};
