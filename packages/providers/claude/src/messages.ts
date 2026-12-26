/** What Claude Code's messages say about a turn. */
import type { SDKAssistantMessage, SDKMessage, SDKPartialAssistantMessage, SDKResultMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  type AgentCall,
  callEvent,
  classifyToolType,
  type ConversationTotal,
  failureLine,
  type LineEvents,
  messageEvent,
  millicentsOf,
  type NormalizedStreamEvent,
  thoughtEvent,
  toldText,
  type TokensByKind,
  tokensInAll,
  type TurnOutput,
  type TurnRequest,
  usageEvents,
} from "@factorify/provider-core";
import { Number, Option, Schema } from "effect";

const NOTHING: LineEvents = { events: [] };

const decodeInput = Schema.decodeUnknownOption(Schema.JsonObject);

type ToolUse = Extract<SDKAssistantMessage["message"]["content"][number], { type: "tool_use" }>;

const callOf = ({ id, name, input: raw }: ToolUse): AgentCall => {
  const input = Option.getOrElse(decodeInput(raw), (): Schema.JsonObject => ({}));
  const textOf = (field: string) => (typeof input[field] === "string" && input[field] !== "" ? input[field] : undefined);
  const command = textOf("command");
  const filePath = textOf("file_path") ?? textOf("path");
  return { itemId: id, itemType: classifyToolType(name), title: command ?? filePath ?? name, tool: name, input, command, filePath };
};

/** The program may leave any of them out, whatever the SDK's types say. */
const tokensOf = (usage: SDKAssistantMessage["message"]["usage"] | SDKResultMessage["usage"] | undefined): TokensByKind => ({
  input: usage?.input_tokens ?? 0,
  cacheRead: usage?.cache_read_input_tokens ?? 0,
  cacheWrite: usage?.cache_creation_input_tokens ?? 0,
  output: usage?.output_tokens ?? 0,
});

const usedBy = (turnId: string, usage: TokensByKind) => usageEvents(turnId, { usedTokens: tokensInAll(usage), cachedTokens: usage.cacheRead });

/** What the program counts, over every model and every agent that it started. */
const totalOf = ({ total_cost_usd: costUsd, modelUsage }: SDKResultMessage): ConversationTotal | undefined => {
  if (typeof costUsd !== "number") return undefined;
  const models = Object.values(modelUsage ?? {});
  const sum = (kind: "inputTokens" | "cacheReadInputTokens" | "cacheCreationInputTokens" | "outputTokens") => Number.sumAll(models.map((model) => model[kind] ?? 0));
  return { costUsd, tokens: { input: sum("inputTokens"), cacheRead: sum("cacheReadInputTokens"), cacheWrite: sum("cacheCreationInputTokens"), output: sum("outputTokens") } };
};

/**
 * What a turn added to what the program counts. That is of the whole conversation: one that is carried on, or copied,
 * goes on from the count it had come to. The program starts from nothing when it kept no count, which was so before
 * version 2.1.277 and is so after a turn that was killed. Only then are there no more tokens than the turn's own.
 * When neither fits, nobody can say what the turn cost.
 */
const addedBy = (own: TokensByKind, now: ConversationTotal, conversation: TurnRequest["conversation"]): ConversationTotal | undefined => {
  if (conversation === undefined || tokensInAll(now.tokens) <= tokensInAll(own)) return now;
  const { total } = conversation;
  if (total === undefined) return undefined;
  const since = (kind: keyof TokensByKind) => now.tokens[kind] - total.tokens[kind];
  const tokens = { input: since("input"), cacheRead: since("cacheRead"), cacheWrite: since("cacheWrite"), output: since("output") };
  const costUsd = now.costUsd - total.costUsd;
  return tokensInAll(tokens) >= tokensInAll(own) && costUsd >= 0 ? { costUsd, tokens } : undefined;
};

/** The end of a turn. One marked is_error has failed: its text is never the answer, whatever the program's exit code. */
const readResult = (message: SDKResultMessage, turnId: string, conversation: TurnRequest["conversation"]): LineEvents => {
  // Older versions of the program send no list of errors.
  const held = "structured_output" in message ? Option.getOrUndefined(decodeInput(message.structured_output)) : undefined;
  // Held to a schema, it may say something more after its answer.
  const text = held === undefined ? ("result" in message ? message.result : (message.errors ?? []).join("\n")).trim() : JSON.stringify(held);
  const own = tokensOf(message.usage);
  const usage = usedBy(turnId, own);
  const conversationTotal = totalOf(message);
  const added = conversationTotal && addedBy(own, conversationTotal, conversation);
  // Its own tokens leave out those of the agents that it started.
  const tokens = added && tokensInAll(added.tokens) > 0 ? added.tokens : message.usage && own;
  const spent = {
    ...(added ? { costMillicents: millicentsOf(added.costUsd) } : {}),
    ...(tokens ? { tokens } : {}),
    ...(conversationTotal ? { conversationTotal } : {}),
  };
  if (message.is_error) {
    const failure = failureLine(turnId, 0, text || `Agent turn failed (${message.subtype})`);
    return { ...failure, ...spent, turnFailed: true, events: [...failure.events, ...usage] };
  }
  return text ? { ...spent, finalAssistantText: text, events: [messageEvent(turnId, text, { done: true }), ...usage] } : { ...spent, events: usage };
};

/**
 * Reads the messages of one turn, which may carry a conversation on. The program sends each piece of a text or thought
 * as it is written, and then the whole of it, which takes the place of the pieces.
 */
export const messageReader = (turnId: string, conversation?: TurnRequest["conversation"]): ((message: SDKMessage) => TurnOutput) => {
  let isWriting = false;
  let thoughts = 1;
  const calls = new Map<string, AgentCall>();

  const startCall = (block: ToolUse): NormalizedStreamEvent => {
    const call = callOf(block);
    calls.set(block.id, call);
    return callEvent(call, "inProgress");
  };

  /** What came of the calls. The program says it in the place of the user, as it tells the model. */
  const endCalls = ({ message: { content } }: SDKUserMessage): LineEvents => {
    if (!Array.isArray(content)) return NOTHING;
    const events = content.flatMap((block) => {
      const call = block.type === "tool_result" ? calls.get(block.tool_use_id) : undefined;
      return block.type === "tool_result" && call ? [callEvent(call, block.is_error ? "failed" : "completed", toldText(block.content))] : [];
    });
    return { events };
  };

  const readPiece = ({ event }: SDKPartialAssistantMessage): LineEvents => {
    // An answer that broke off may be started again.
    if (event.type === "message_start") isWriting = false;
    if (event.type !== "content_block_delta") return NOTHING;
    const { delta } = event;
    if (delta.type === "text_delta" && delta.text) {
      // A turn shows one answer: a new text takes the place of the one before it.
      const piece = messageEvent(turnId, delta.text, { append: isWriting });
      isWriting = true;
      return { assistantDelta: delta.text, events: [piece] };
    }
    if (delta.type !== "thinking_delta" || !delta.thinking) return NOTHING;
    return { events: [thoughtEvent(`${turnId}_think_${thoughts}`, delta.thinking, { append: true })] };
  };

  const readWhole = ({ message }: SDKAssistantMessage): LineEvents => {
    const events: Array<NormalizedStreamEvent> = [];
    let finalAssistantText: string | undefined;
    for (const block of message.content) {
      if (block.type === "thinking" && block.thinking) {
        events.push(thoughtEvent(`${turnId}_think_${thoughts}`, block.thinking, { done: true }));
        thoughts += 1;
      } else if (block.type === "tool_use") {
        events.push(startCall(block));
      } else if (block.type === "text" && block.text) {
        isWriting = false;
        finalAssistantText = block.text;
        events.push(messageEvent(turnId, block.text));
      }
    }
    return { ...(finalAssistantText === undefined ? {} : { finalAssistantText }), events: [...events, ...usedBy(turnId, tokensOf(message.usage))] };
  };

  const read = (message: SDKMessage): LineEvents => {
    if (message.type === "result") return readResult(message, turnId, conversation);
    if (message.type === "system" && message.subtype === "init") return { model: message.model, events: [] };
    if (message.type === "user") return endCalls(message);
    if (message.type !== "assistant" && message.type !== "stream_event") return NOTHING;
    if (message.parent_tool_use_id) {
      // From an agent that this one started. What it does is shown, what it says is not the answer.
      return message.type === "assistant" ? { events: message.message.content.flatMap((block) => (block.type === "tool_use" ? [startCall(block)] : [])) } : NOTHING;
    }
    return message.type === "assistant" ? readWhole(message) : readPiece(message);
  };
  return (message) => ({ ...("session_id" in message && message.session_id ? { nativeSessionId: message.session_id } : {}), ...read(message) });
};
