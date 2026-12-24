import type { ToolCallStatus, ToolKind } from "@agentclientprotocol/sdk";
import { callEvent, type LineEvents, messageEvent, millicentsOf, type NormalizedStreamEvent, thoughtEvent, usageEvents } from "@factorify/provider-core";
import { Option, type Schema } from "effect";
import { type Chunk, decodeUpdate, type ToolCall, type Usage } from "./wire";

const ITEM_TYPES: Readonly<Record<string, NormalizedStreamEvent["itemType"]>> = {
  execute: "command_execution",
  edit: "file_change",
  delete: "file_change",
  move: "file_change",
  search: "web_search",
  fetch: "web_search",
} satisfies { readonly [K in ToolKind]?: NormalizedStreamEvent["itemType"] };

const STATUSES: Readonly<Record<string, NormalizedStreamEvent["status"]>> = {
  completed: "completed",
  failed: "failed",
} satisfies { readonly [S in ToolCallStatus]?: NormalizedStreamEvent["status"] };

/** What has come of a call. Some agents only give it as their own data. */
const outputOf = ({ content = [], rawOutput }: ToolCall): string => {
  const said = content.flatMap((part) => (part.content?.text ? [part.content.text] : part.path ? [part.path] : []));
  if (said.length > 0) return said.join("\n");
  return typeof rawOutput === "string" ? rawOutput : rawOutput === undefined ? "" : JSON.stringify(rawOutput);
};

export interface UpdateReader {
  /** What a session/update says about the turn; undefined for one that says nothing. */
  readonly read: (params: Schema.Json | undefined) => LineEvents | undefined;
  /** What is known of a tool call, so that a request about it can be judged by its kind and files. */
  readonly toolCall: (id: string | undefined) => ToolCall | undefined;
  /** Called as the prompt is sent. What comes before is the conversation so far, played back. */
  readonly begin: (session: { readonly id: string; readonly isNew: boolean }) => void;
  /** The last message that the agent has said, which is then over: it answers the next prompt with another one. */
  readonly takeAnswer: () => string;
}

export const makeUpdateReader = (turnId: string): UpdateReader => {
  const tools = new Map<string, ToolCall>();
  let sessionId: string | undefined;
  /** The message that it is saying. */
  let message = "";
  let messageId: string | undefined;
  let answer = "";
  // The protocol says what the whole conversation has cost, so a turn's cost is what it added.
  let costBefore: number | undefined;
  let thoughts = 0;
  let isThinking = false;

  const thought = (text: string, done = false) => thoughtEvent(`${turnId}_think_${thoughts}`, text, { append: true, done });
  /** The protocol never says that a thought is over: it is when something else begins. */
  const endThought = (): ReadonlyArray<NormalizedStreamEvent> => {
    if (!isThinking) return [];
    isThinking = false;
    return [thought("", true)];
  };

  const readThought = ({ content: { text } }: Chunk): LineEvents | undefined => {
    if (!text) return undefined;
    if (!isThinking) thoughts += 1;
    isThinking = true;
    return { events: [thought(text)] };
  };

  const readMessage = ({ content: { text }, messageId: of }: Chunk): LineEvents | undefined => {
    if (!text) return undefined;
    if (of !== messageId) message = "";
    messageId = of;
    message += text;
    answer = message;
    return { assistantDelta: text, finalAssistantText: answer, events: [...endThought(), messageEvent(turnId, text, { append: true })] };
  };

  const readTool = (changed: ToolCall): LineEvents | undefined => {
    if (changed.toolCallId === undefined) return undefined;
    const isNew = !tools.has(changed.toolCallId);
    // The agent's last message is its answer, and text after a new tool call starts another one.
    if (isNew) message = "";
    const tool = { ...tools.get(changed.toolCallId), ...changed };
    tools.set(changed.toolCallId, tool);
    const call = {
      itemId: `${turnId}_tool_${changed.toolCallId}`,
      itemType: ITEM_TYPES[tool.kind ?? ""] ?? "mcp_tool_call",
      title: tool.title ?? tool.kind ?? "Tool",
      input: tool.rawInput,
      filePath: tool.locations?.[0]?.path,
    };
    return { events: [...(isNew ? endThought() : []), callEvent(call, STATUSES[tool.status ?? ""] ?? "inProgress", outputOf(tool))] };
  };

  const readUsage = (usage: Usage): LineEvents | undefined => {
    const spent = usage.cost?.currency === "USD" ? usage.cost.amount : undefined;
    if (sessionId === undefined) {
      costBefore = spent ?? costBefore;
      return undefined;
    }
    return {
      ...(spent === undefined || costBefore === undefined ? {} : { costMillicents: millicentsOf(spent - costBefore) }),
      events: usageEvents(turnId, { usedTokens: usage.used ?? 0, maxTokens: usage.size }),
    };
  };

  return {
    begin: ({ id, isNew }) => {
      sessionId = id;
      if (isNew) costBefore = 0;
    },
    takeAnswer: () => {
      const taken = answer.trim();
      message = "";
      answer = "";
      return taken;
    },
    toolCall: (id) => (id === undefined ? undefined : tools.get(id)),
    read: (params) => {
      const decoded = params === undefined ? undefined : Option.getOrUndefined(decodeUpdate(params));
      if (decoded === undefined) return undefined;
      const { update } = decoded;
      const isOurs = decoded.sessionId === sessionId;
      // What its conversation has cost may come before the conversation is open.
      if (update.sessionUpdate === "usage_update") return isOurs || sessionId === undefined ? readUsage(update) : undefined;
      if (!isOurs) return undefined;
      if (update.sessionUpdate === "agent_message_chunk") return readMessage(update);
      if (update.sessionUpdate === "agent_thought_chunk") return readThought(update);
      return update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update" ? readTool(update) : undefined;
    },
  };
};
