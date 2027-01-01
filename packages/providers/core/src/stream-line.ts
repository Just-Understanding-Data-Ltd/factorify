import { Effect, flow, Option, Schema } from "effect";
import type { TokenUsage } from "./turn-failure";
import { isRateLimitMsg } from "./failure";
import type { ConversationTotal, TokensByKind } from "./usage";

export interface NormalizedStreamEvent {
  readonly itemId: string;
  readonly itemType:
    | "reasoning"
    | "command_execution"
    | "file_change"
    | "mcp_tool_call"
    | "dynamic_tool_call"
    | "web_search"
    | "message_delta"
    | "token_usage";
  readonly status: "inProgress" | "completed" | "failed";
  readonly title: string;
  readonly detailText: string;
  readonly payloadJson?: string;
  readonly appendDelta?: boolean;
  readonly usedTokens?: number;
  readonly maxTokens?: number;
  readonly cachedTokens?: number;
  readonly reasoningTokens?: number;
}

/** What one line of a CLI's output says about its turn. */
export interface LineEvents {
  readonly assistantDelta?: string;
  readonly finalAssistantText?: string;
  readonly errorMessage?: string;
  readonly rateLimited?: boolean;
  /** The CLI reported this turn as failed, even if the process exits 0. */
  readonly turnFailed?: boolean;
  /** What the turn has cost so far, at list price. */
  readonly costMillicents?: number;
  /** What this step cost by itself, from an agent that keeps no total. */
  readonly addedCostMillicents?: number;
  readonly events: ReadonlyArray<NormalizedStreamEvent>;
  /** What the turn has used so far. */
  readonly tokens?: TokensByKind;
  /** The model that answers, by its full name. */
  readonly model?: string;
  readonly conversationTotal?: ConversationTotal;
}

/** What a turn said in one step, with the agent's id for the conversation once it is known. */
export interface TurnOutput extends LineEvents {
  readonly nativeSessionId?: string;
}

/**
 * An optional field that counts as absent when an agent sends something else in it. Each agent has
 * shapes of its own, so one odd field never fails the whole line.
 */
export const lenient = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
  Schema.optionalKey(schema.pipe(Schema.catchDecoding(() => Effect.succeedNone)));

export const classifyToolType = (toolName: string): NormalizedStreamEvent["itemType"] => {
  const lower = toolName.toLowerCase();
  // Its name is its author's choice, and says nothing of its kind.
  if (lower.startsWith("mcp_")) return "mcp_tool_call";
  if (lower.includes("bash") || lower.includes("command") || lower.includes("shell") || lower.includes("exec")) {
    return "command_execution";
  }
  if (lower.includes("edit") || lower.includes("write") || lower.includes("patch") || lower.includes("file")) {
    return "file_change";
  }
  if (lower.includes("search") || lower.includes("web")) {
    return "web_search";
  }
  return "mcp_tool_call";
};

/** The most that is kept of what came out of one call. */
const MAX_OUTPUT_CHARS = 20_000;

/** Without its middle when it is longer than that: how it began and how it ended say most. */
export const shortened = (output: string, longest: number): string => {
  const over = output.length - longest;
  if (over <= 0) return output;
  const half = Math.max(1, Math.floor(longest / 2));
  return `${output.slice(0, half)}\n\n(${over} characters left out)\n\n${output.slice(-half)}`;
};

/** A tool that an agent calls, or a command that it runs. */
export interface AgentCall extends Pick<NormalizedStreamEvent, "itemId" | "itemType" | "title"> {
  /** The tool, as the agent calls it. */
  readonly tool?: string | undefined;
  readonly input?: Schema.Json | undefined;
  readonly command?: string | undefined;
  readonly filePath?: string | undefined;
  readonly exitCode?: number | undefined;
}

/**
 * A call as it stands: `payloadJson` says what was asked, and `detailText` what has come of it. An end
 * that does not say again what was asked leaves that as it was.
 */
export const callEvent = ({ itemId, itemType, title, ...asked }: AgentCall, status: NormalizedStreamEvent["status"], output = ""): NormalizedStreamEvent => {
  const payloadJson = JSON.stringify(asked);
  return { itemId, itemType, status, title, detailText: shortened(output, MAX_OUTPUT_CHARS), ...(payloadJson === "{}" ? {} : { payloadJson }) };
};

const decodeTold = Schema.decodeUnknownOption(
  Schema.Union([Schema.String, Schema.Array(Schema.Struct({ type: lenient(Schema.String), text: lenient(Schema.String) }))]),
);

/** What a tool told its agent, as text. A picture is only named: nobody reads its bytes. */
export const toldText = flow(
  decodeTold,
  Option.match({
    onNone: () => "",
    onSome: (told) => (typeof told === "string" ? told : told.map(({ type = "", text = `[${type}]` }) => text).join("\n")),
  }),
);

const MILLICENTS_PER_USD = 100_000;

/** US dollars as whole millicents. A turn that cost something never comes out free. */
export const millicentsOf = (usd: number): number => (usd > 0 ? Math.max(1, Math.round(usd * MILLICENTS_PER_USD)) : 0);

/** The tokens a turn has used, as an event; none when they are not known. */
export const usageEvents = (turnId: string, usage: TokenUsage | undefined): ReadonlyArray<NormalizedStreamEvent> => {
  const { usedTokens = 0, maxTokens = 0, cachedTokens = 0, reasoningTokens = 0 } = usage ?? {};
  if (!(usedTokens > 0)) return [];
  return [{
    itemId: `${turnId}_usage`,
    itemType: "token_usage",
    status: "completed",
    title: "Context usage",
    detailText: "",
    usedTokens,
    ...(maxTokens > 0 ? { maxTokens } : {}),
    ...(cachedTokens > 0 ? { cachedTokens } : {}),
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
  }];
};

/** Text of the answer: a piece of it (append), or all of it so far. */
export const messageEvent = (
  turnId: string,
  text: string,
  options: { readonly append?: boolean; readonly done?: boolean; readonly itemId?: string } = {},
): NormalizedStreamEvent => ({
  itemId: options.itemId ?? `${turnId}_msg`,
  itemType: "message_delta",
  status: options.done ? "completed" : "inProgress",
  title: "Assistant response",
  detailText: text,
  appendDelta: options.append ?? false,
});

/** A thought of the model's: a piece of it (append), or all of it. */
export const thoughtEvent = (itemId: string, text: string, { append = false, done = false }: { readonly append?: boolean; readonly done?: boolean } = {}): NormalizedStreamEvent => ({
  itemId,
  itemType: "reasoning",
  status: done ? "completed" : "inProgress",
  title: append ? "Thinking" : text.slice(0, 80).replace(/\s+/g, " "),
  detailText: text,
  appendDelta: append,
});

/** A failed turn, telling a provider's usage limit from any other error. */
export const failureLine = (turnId: string, seq: number, message: string): LineEvents & { readonly errorMessage: string } => {
  const limited = isRateLimitMsg(message);
  return {
    errorMessage: message,
    ...(limited ? { rateLimited: true } : {}),
    events: [
      {
        itemId: `${turnId}_err_${seq}`,
        itemType: "dynamic_tool_call",
        status: "failed",
        title: limited ? "Provider quota / rate limit" : "Agent error",
        detailText: message,
      },
    ],
  };
};
