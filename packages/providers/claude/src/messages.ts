/** What Claude Code's messages say about a turn. */
import type { SDKAssistantMessage, SDKMessage, SDKPartialAssistantMessage, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  classifyToolType,
  failureLine,
  type LineEvents,
  messageEvent,
  millicentsOf,
  type NormalizedStreamEvent,
  type TurnOutput,
  usageEvents,
} from "@factorify/provider-core";
import { Option, Schema } from "effect";

const NOTHING: LineEvents = { events: [] };

const decodeInput = Schema.decodeUnknownOption(Schema.JsonObject);

type ToolUse = Extract<SDKAssistantMessage["message"]["content"][number], { type: "tool_use" }>;

const toolEvent = ({ id, name, input: raw }: ToolUse): NormalizedStreamEvent => {
  const input = Option.getOrElse(decodeInput(raw), (): Schema.JsonObject => ({}));
  const textOf = (field: string) => (typeof input[field] === "string" ? input[field] : "");
  const command = textOf("command");
  const filePath = textOf("file_path") || textOf("path");
  return {
    itemId: id,
    itemType: classifyToolType(name),
    status: "inProgress",
    title: command || filePath || name,
    detailText: JSON.stringify(input, null, 2),
    payloadJson: JSON.stringify({ tool: name, command: command || undefined, filePath: filePath || undefined }),
  };
};

const usedBy = (turnId: string, usage: SDKAssistantMessage["message"]["usage"] | SDKResultMessage["usage"] | undefined) => {
  if (!usage) return [];
  const { input_tokens: input, output_tokens: output, cache_creation_input_tokens: written, cache_read_input_tokens: read } = usage;
  const cachedTokens = read ?? 0;
  // The program may leave any of them out, whatever the SDK's types say.
  return usageEvents(turnId, { usedTokens: (input ?? 0) + (output ?? 0) + (written ?? 0) + cachedTokens, cachedTokens });
};

/** The end of a turn. One marked is_error has failed: its text is never the answer, whatever the program's exit code. */
const readResult = (message: SDKResultMessage, turnId: string): LineEvents => {
  // Older versions of the program send no list of errors.
  const text = ("result" in message ? message.result : (message.errors ?? []).join("\n")).trim();
  const usage = usedBy(turnId, message.usage);
  const cost = typeof message.total_cost_usd === "number" ? { costMillicents: millicentsOf(message.total_cost_usd) } : {};
  if (message.is_error) {
    const failure = failureLine(turnId, 0, text || `Agent turn failed (${message.subtype})`);
    return { ...failure, ...cost, turnFailed: true, events: [...failure.events, ...usage] };
  }
  return text ? { ...cost, finalAssistantText: text, events: [messageEvent(turnId, text, { done: true }), ...usage] } : { ...cost, events: usage };
};

/**
 * Reads the messages of one turn. The program sends each piece of a text or thought as it is
 * written, and then the whole of it, which takes the place of the pieces.
 */
export const messageReader = (turnId: string): ((message: SDKMessage) => TurnOutput) => {
  let isWriting = false;
  let thoughts = 1;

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
    const thought = { itemId: `${turnId}_think_${thoughts}`, title: "Thinking", detailText: delta.thinking };
    return { events: [{ ...thought, itemType: "reasoning", status: "inProgress", appendDelta: true }] };
  };

  const readWhole = ({ message }: SDKAssistantMessage): LineEvents => {
    const events: Array<NormalizedStreamEvent> = [];
    let finalAssistantText: string | undefined;
    for (const block of message.content) {
      if (block.type === "thinking" && block.thinking) {
        const title = block.thinking.slice(0, 80).replace(/\s+/g, " ");
        events.push({ itemId: `${turnId}_think_${thoughts}`, itemType: "reasoning", status: "completed", title, detailText: block.thinking });
        thoughts += 1;
      } else if (block.type === "tool_use") {
        events.push(toolEvent(block));
      } else if (block.type === "text" && block.text) {
        isWriting = false;
        finalAssistantText = block.text;
        events.push(messageEvent(turnId, block.text));
      }
    }
    return { ...(finalAssistantText === undefined ? {} : { finalAssistantText }), events: [...events, ...usedBy(turnId, message.usage)] };
  };

  const read = (message: SDKMessage): LineEvents => {
    if (message.type === "result") return readResult(message, turnId);
    if (message.type !== "assistant" && message.type !== "stream_event") return NOTHING;
    if (message.parent_tool_use_id) {
      // From an agent that this one started. What it does is shown, what it says is not the answer.
      return message.type === "assistant" ? { events: message.message.content.flatMap((block) => (block.type === "tool_use" ? [toolEvent(block)] : [])) } : NOTHING;
    }
    return message.type === "assistant" ? readWhole(message) : readPiece(message);
  };
  return (message) => ({ ...("session_id" in message && message.session_id ? { nativeSessionId: message.session_id } : {}), ...read(message) });
};
