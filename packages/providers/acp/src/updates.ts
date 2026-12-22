import { type LineEvents, messageEvent, millicentsOf, type NormalizedStreamEvent } from "@tx-agent-kit/provider-core";
import { Option, type Schema } from "effect";
import { decodeChunk, decodeToolCall, decodeUpdate, decodeUsage, type ToolCall } from "./wire";

const ITEM_TYPES: Readonly<Record<string, NormalizedStreamEvent["itemType"]>> = {
  execute: "command_execution",
  edit: "file_change",
  delete: "file_change",
  move: "file_change",
  search: "web_search",
  fetch: "web_search",
};

const STATUSES: Readonly<Record<string, NormalizedStreamEvent["status"]>> = { completed: "completed", failed: "failed" };

const detailOf = ({ content, rawInput }: ToolCall): string => {
  const said = (content ?? []).flatMap((part) => (part.content?.text ? [part.content.text] : part.path ? [part.path] : []));
  return said.length > 0 ? said.join("\n") : rawInput === undefined ? "" : JSON.stringify(rawInput, null, 2);
};

export interface UpdateReader {
  /** What a session/update says about the turn; undefined for one that says nothing. */
  readonly read: (params: Schema.Json | undefined) => LineEvents | undefined;
  /** What is known of a tool call, so that a request about it can be judged by its kind and files. */
  readonly toolCall: (id: string | undefined) => ToolCall | undefined;
  /** Called as the prompt is sent. What comes before is the conversation so far, played back. */
  readonly begin: (session: { readonly id: string; readonly isNew: boolean }) => void;
}

export const makeUpdateReader = (turnId: string): UpdateReader => {
  const tools = new Map<string, ToolCall>();
  let sessionId: string | undefined;
  let answer = "";
  let messageId: string | undefined;
  // The protocol says what the whole conversation has cost, so a turn's cost is what it added.
  let costBefore: number | undefined;

  const readMessage = (update: Schema.JsonObject): LineEvents | undefined => {
    const chunk = Option.getOrUndefined(decodeChunk(update));
    const text = chunk?.content.text;
    if (!text) return undefined;
    if (chunk?.messageId !== messageId) answer = "";
    messageId = chunk?.messageId;
    answer += text;
    return { assistantDelta: text, finalAssistantText: answer, events: [messageEvent(turnId, text, { append: true })] };
  };

  const readThought = (update: Schema.JsonObject): LineEvents | undefined => {
    const text = Option.getOrUndefined(decodeChunk(update))?.content.text;
    if (!text) return undefined;
    return {
      events: [{ itemId: `${turnId}_think`, itemType: "reasoning", status: "inProgress", title: "Thinking", detailText: text, appendDelta: true }],
    };
  };

  const readTool = (update: Schema.JsonObject): LineEvents | undefined => {
    const changed = Option.getOrUndefined(decodeToolCall(update));
    if (changed?.toolCallId === undefined) return undefined;
    // The agent's last message is its answer, and text after a new tool call starts another one.
    if (!tools.has(changed.toolCallId)) answer = "";
    const tool = { ...tools.get(changed.toolCallId), ...changed };
    tools.set(changed.toolCallId, tool);
    return {
      events: [
        {
          itemId: `${turnId}_tool_${changed.toolCallId}`,
          itemType: ITEM_TYPES[tool.kind ?? ""] ?? "mcp_tool_call",
          status: STATUSES[tool.status ?? ""] ?? "inProgress",
          title: tool.title ?? tool.kind ?? "Tool",
          detailText: detailOf(tool),
        },
      ],
    };
  };

  const readUsage = (update: Schema.JsonObject): LineEvents | undefined => {
    const usage = Option.getOrUndefined(decodeUsage(update));
    if (usage === undefined) return undefined;
    const spent = usage.cost?.currency === "USD" ? usage.cost.amount : undefined;
    if (sessionId === undefined) {
      costBefore = spent ?? costBefore;
      return undefined;
    }
    return {
      ...(spent === undefined || costBefore === undefined ? {} : { costMillicents: millicentsOf(spent - costBefore) }),
      events: usage.used
        ? [
            {
              itemId: `${turnId}_usage`,
              itemType: "token_usage",
              status: "completed",
              title: "Context usage",
              detailText: "",
              usedTokens: usage.used,
              ...(usage.size ? { maxTokens: usage.size } : {}),
            },
          ]
        : [],
    };
  };

  return {
    begin: ({ id, isNew }) => {
      sessionId = id;
      if (isNew) costBefore = 0;
    },
    toolCall: (id) => (id === undefined ? undefined : tools.get(id)),
    read: (params) => {
      const decoded = params === undefined ? undefined : Option.getOrUndefined(decodeUpdate(params));
      if (decoded === undefined) return undefined;
      const { update } = decoded;
      const kind = update["sessionUpdate"];
      if (kind === "usage_update" && (sessionId === undefined || decoded.sessionId === sessionId)) return readUsage(update);
      if (decoded.sessionId !== sessionId) return undefined;
      if (kind === "agent_message_chunk") return readMessage(update);
      if (kind === "agent_thought_chunk") return readThought(update);
      return kind === "tool_call" || kind === "tool_call_update" ? readTool(update) : undefined;
    },
  };
};
