import { Effect, Option, Schema } from "effect";
import { isRateLimitMsg } from "./failure";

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

const RawUsage = Schema.Struct({
  input_tokens: lenient(Schema.Number),
  output_tokens: lenient(Schema.Number),
  cache_read_input_tokens: lenient(Schema.Number),
  cache_creation_input_tokens: lenient(Schema.Number),
  cached_input_tokens: lenient(Schema.Number),
  thinking_tokens: lenient(Schema.Number),
  cache_read_tokens: lenient(Schema.Number),
  total_tokens: lenient(Schema.Number),
  input: lenient(Schema.Number),
  output: lenient(Schema.Number),
  cacheRead: lenient(Schema.Number),
  cacheWrite: lenient(Schema.Number),
  reasoning: lenient(Schema.Number),
  totalTokens: lenient(Schema.Number),
  cost: lenient(Schema.Struct({ total: lenient(Schema.Number) })),
});
type RawUsage = typeof RawUsage.Type;

const RawContentBlock = Schema.Struct({
  type: lenient(Schema.String),
  id: lenient(Schema.String),
  name: lenient(Schema.String),
  text: lenient(Schema.String),
  thinking: lenient(Schema.String),
  input: lenient(Schema.Record(Schema.String, Schema.Json)),
});

const RawJsonObj = Schema.Struct({
  type: lenient(Schema.String),
  event: lenient(Schema.String),
  subtype: lenient(Schema.String),
  is_error: lenient(Schema.Boolean),
  total_cost_usd: lenient(Schema.Number),
  id: lenient(Schema.String),
  session_id: lenient(Schema.String),
  thread_id: lenient(Schema.String),
  conversation_id: lenient(Schema.String),
  result: lenient(
    Schema.Union([
      Schema.String,
      Schema.Struct({
        conversation_id: lenient(Schema.String),
        status: lenient(Schema.String),
        response: lenient(Schema.String),
        error: lenient(Schema.String),
        usage: lenient(RawUsage),
      }),
    ]),
  ),
  step_update: lenient(
    Schema.Struct({
      conversation_id: lenient(Schema.String),
      step_index: lenient(Schema.Number),
      state: lenient(Schema.String),
      step_type: lenient(Schema.String),
      text_delta: lenient(Schema.String),
      thought_delta: lenient(Schema.String),
      tool_name: lenient(Schema.String),
      usage: lenient(RawUsage),
    }),
  ),
  assistantMessageEvent: lenient(
    Schema.Struct({
      type: lenient(Schema.String),
      delta: lenient(Schema.String),
      contentIndex: lenient(Schema.Number),
    }),
  ),
  error: lenient(Schema.Union([Schema.Struct({ message: lenient(Schema.String) }), Schema.String])),
  text: lenient(Schema.String),
  delta: lenient(
    Schema.Union([
      Schema.String,
      Schema.Struct({
        type: lenient(Schema.String),
        text: lenient(Schema.String),
        thinking: lenient(Schema.String),
      }),
    ]),
  ),
  item: lenient(
    Schema.Struct({
      id: lenient(Schema.String),
      type: lenient(Schema.String),
      text: lenient(Schema.String),
      command: lenient(Schema.String),
      aggregated_output: lenient(Schema.String),
      exit_code: lenient(Schema.Number),
      status: lenient(Schema.String),
      tool: lenient(Schema.String),
      arguments: lenient(Schema.Json),
    }),
  ),
  message: lenient(
    Schema.Union([
      Schema.String,
      Schema.Struct({
        role: lenient(Schema.String),
        content: lenient(Schema.Union([Schema.String, Schema.Array(RawContentBlock)])),
        usage: lenient(RawUsage),
        stopReason: lenient(Schema.String),
        errorMessage: lenient(Schema.String),
      }),
    ]),
  ),
  usage: lenient(RawUsage),
  toolCallId: lenient(Schema.String),
  toolName: lenient(Schema.String),
  args: lenient(Schema.Json),
  isError: lenient(Schema.Boolean),
});

export type AgentLine = typeof RawJsonObj.Type;

const decodeRawLine = Schema.decodeOption(Schema.fromJsonString(Schema.Json));
const decodeAgentLine = Schema.decodeUnknownOption(RawJsonObj);

export const classifyToolType = (toolName: string): NormalizedStreamEvent["itemType"] => {
  const lower = toolName.toLowerCase();
  // Its name is its author's choice, and says nothing of its kind.
  if (lower.startsWith("mcp__")) return "mcp_tool_call";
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

const MILLICENTS_PER_USD = 100_000;

/** US dollars as whole millicents. A turn that cost something never comes out free. */
export const millicentsOf = (usd: number): number => (usd > 0 ? Math.max(1, Math.round(usd * MILLICENTS_PER_USD)) : 0);

/** The context a turn used, as an event; none when the line reports no usage. */
export const usageEvents = (turnId: string, u: RawUsage | undefined): ReadonlyArray<NormalizedStreamEvent> => {
  if (!u) return [];
  const used =
    u.total_tokens ??
    u.totalTokens ??
    (u.input_tokens ?? u.input ?? 0) +
      (u.cache_creation_input_tokens ?? u.cacheWrite ?? 0) +
      // Codex's cached_input_tokens are part of input_tokens (OpenAI semantics); Claude's
      // cache_read_input_tokens and pi's cacheRead are not, so only those are added.
      (u.cache_read_input_tokens ?? (u.cached_input_tokens !== undefined ? 0 : (u.cache_read_tokens ?? u.cacheRead ?? 0))) +
      (u.output_tokens ?? u.output ?? 0);
  if (used <= 0) return [];
  const cached = u.cache_read_input_tokens ?? u.cached_input_tokens ?? u.cache_read_tokens ?? u.cacheRead;
  const reasoning = u.thinking_tokens ?? u.reasoning;
  return [{
    itemId: `${turnId}_usage`,
    itemType: "token_usage",
    status: "completed",
    title: "Context usage",
    detailText: "",
    usedTokens: used,
    ...(cached !== undefined && cached > 0 ? { cachedTokens: cached } : {}),
    ...(reasoning !== undefined && reasoning > 0 ? { reasoningTokens: reasoning } : {}),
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

/** The provider's id for the conversation, under whichever name its lines give it. */
const nativeSessionIdOf = (line: AgentLine): string | undefined =>
  line.session_id ||
  line.thread_id ||
  line.conversation_id ||
  line.step_update?.conversation_id ||
  (typeof line.result === "object" ? line.result.conversation_id : undefined) ||
  (line.type === "session" ? line.id : undefined) ||
  undefined;

const errorTextOf = ({ error, message }: AgentLine): string =>
  (typeof error === "string" ? error : error?.message) || (typeof message === "string" ? message : "") || "Agent turn failed";

/** A bare piece of text or thinking, for lines no provider claims. */
const looseDelta = (line: AgentLine, turnId: string, seq: number): LineEvents => {
  const thinking = typeof line.delta === "object" && !line.delta.text ? line.delta.thinking : undefined;
  if (thinking) {
    return {
      events: [
        { itemId: `${turnId}_think_${seq}`, itemType: "reasoning", status: "inProgress", title: "Reasoning", detailText: thinking, appendDelta: true },
      ],
    };
  }
  const text = typeof line.delta === "string" ? line.delta : (line.delta?.text ?? line.text);
  return text ? { assistantDelta: text, events: [messageEvent(turnId, text, { append: true })] } : { events: [] };
};

/**
 * Read one line of an agent CLI's NDJSON output as stream events. `readLine` knows the CLI's own
 * lines; errors, session ids and plain text mean the same for all of them.
 */
export const readStreamLine = (
  readLine: (line: AgentLine, turnId: string, seq: number) => LineEvents | undefined,
  line: string,
  turnId: string,
  seq: number,
): TurnOutput => {
  const trimmed = line.trim();
  if (!trimmed) return { events: [] };
  const parsed = decodeRawLine(trimmed);
  if (Option.isNone(parsed)) {
    return { assistantDelta: `${trimmed}\n`, events: [messageEvent(turnId, `${trimmed}\n`, { append: true })] };
  }
  // Valid JSON that is not an object (null, a number, an array) carries no events.
  const decoded = decodeAgentLine(parsed.value);
  if (Option.isNone(decoded)) return { events: [] };
  const agentLine = decoded.value;
  const nativeSessionId = nativeSessionIdOf(agentLine);
  const said =
    agentLine.type === "error" || agentLine.type === "turn.failed"
      ? failureLine(turnId, seq, errorTextOf(agentLine))
      : readLine(agentLine, turnId, seq);
  return {
    ...(nativeSessionId ? { nativeSessionId } : {}),
    ...(said && said.events.length > 0 ? said : looseDelta(agentLine, turnId, seq)),
  };
};
