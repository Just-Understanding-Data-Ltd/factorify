import { Effect, Option, Schema } from "effect";
import type { AgentProtocolKind } from "./protocol";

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

export interface NormalizedLineOutput {
  readonly nativeSessionId?: string;
  readonly assistantDelta?: string;
  readonly finalAssistantText?: string;
  readonly errorMessage?: string;
  readonly rateLimited?: boolean;
  /** The CLI reported this turn as failed, even if the process exits 0. */
  readonly turnFailed?: boolean;
  readonly events: ReadonlyArray<NormalizedStreamEvent>;
}

/**
 * Each CLI emits its own NDJSON shapes, so every wire field is optional and a
 * field of an unexpected type is dropped rather than failing the whole line.
 */
const lenient = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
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
    }),
  ),
  message: lenient(
    Schema.Union([
      Schema.String,
      Schema.Struct({
        role: lenient(Schema.String),
        content: lenient(Schema.Union([Schema.String, Schema.Array(RawContentBlock)])),
        usage: lenient(RawUsage),
      }),
    ]),
  ),
  usage: lenient(RawUsage),
});

const decodeRawLine = Schema.decodeOption(Schema.fromJsonString(Schema.Json));
const decodeRawJsonObj = Schema.decodeUnknownOption(RawJsonObj);

const classifyToolType = (toolName: string): NormalizedStreamEvent["itemType"] => {
  const lower = toolName.toLowerCase();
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

const isRateLimitMsg = (text: string): boolean =>
  /rate.?limit|429|quota.?exceeded|usage limit|hit your (usage )?limit|overloaded/i.test(text);

const pushUsageEvent = (
  events: Array<NormalizedStreamEvent>,
  turnId: string,
  u: RawUsage | undefined,
): void => {
  if (!u) return;
  const used =
    u.total_tokens ??
    u.totalTokens ??
    (u.input_tokens ?? u.input ?? 0) +
      (u.cache_creation_input_tokens ?? u.cacheWrite ?? 0) +
      // Codex's cached_input_tokens are part of input_tokens (OpenAI semantics); Claude's
      // cache_read_input_tokens and pi's cacheRead are not, so only those are added.
      (u.cache_read_input_tokens ?? (u.cached_input_tokens !== undefined ? 0 : (u.cache_read_tokens ?? u.cacheRead ?? 0))) +
      (u.output_tokens ?? u.output ?? 0);
  if (used <= 0) return;
  const cached = u.cache_read_input_tokens ?? u.cached_input_tokens ?? u.cache_read_tokens ?? u.cacheRead;
  const reasoning = u.thinking_tokens ?? u.reasoning;
  events.push({
    itemId: `${turnId}_usage`,
    itemType: "token_usage",
    status: "completed",
    title: "Context usage",
    detailText: "",
    usedTokens: used,
    ...(cached !== undefined && cached > 0 ? { cachedTokens: cached } : {}),
    ...(reasoning !== undefined && reasoning > 0 ? { reasoningTokens: reasoning } : {}),
  });
};

/**
 * Normalize a single NDJSON line from Claude (--output-format stream-json), Codex (exec --json),
 * ACP/agy (--output-format stream-json), or Pi (--mode json) into T3-style AgentStreamItem events.
 */
export const normalizeProtocolLine = (
  _protocol: AgentProtocolKind,
  line: string,
  turnId: string,
  seq: number,
): NormalizedLineOutput => {
  const trimmed = line.trim();
  if (!trimmed) return { events: [] };

  const parsed = decodeRawLine(trimmed);
  if (Option.isNone(parsed)) {
    return {
      assistantDelta: `${trimmed}\n`,
      events: [
        {
          itemId: `${turnId}_msg`,
          itemType: "message_delta",
          status: "inProgress",
          title: "Assistant response",
          detailText: `${trimmed}\n`,
          appendDelta: true,
        },
      ],
    };
  }
  // Valid JSON that is not an object (null, a number, an array) carries no events.
  const decoded = decodeRawJsonObj(parsed.value);
  if (Option.isNone(decoded)) return { events: [] };
  const obj = decoded.value;

  const agyResultObj = typeof obj.result === "object" && obj.result !== null ? obj.result : undefined;
  const nativeSessionId =
    obj.session_id ||
    obj.thread_id ||
    obj.conversation_id ||
    obj.step_update?.conversation_id ||
    agyResultObj?.conversation_id ||
    (obj.type === "session" ? obj.id : undefined);

  const events: Array<NormalizedStreamEvent> = [];
  let assistantDelta: string | undefined;
  let finalAssistantText: string | undefined;
  let errorMessage: string | undefined;
  let rateLimited = false;

  // 0. Codex / generic error or turn.failed events
  if (obj.type === "error" || obj.type === "turn.failed") {
    const rawErr =
      typeof obj.error === "string"
        ? obj.error
        : typeof obj.error === "object" && obj.error?.message
          ? obj.error.message
          : typeof obj.message === "string"
            ? obj.message
            : "Agent turn failed";
    errorMessage = rawErr;
    rateLimited = isRateLimitMsg(rawErr);
    events.push({
      itemId: `${turnId}_err_${seq}`,
      itemType: "dynamic_tool_call",
      status: "failed",
      title: rateLimited ? "Provider quota / rate limit" : "Agent error",
      detailText: rawErr,
    });
    return {
      ...(nativeSessionId ? { nativeSessionId } : {}),
      errorMessage,
      ...(rateLimited ? { rateLimited: true } : {}),
      events,
    };
  }

  // 1. agy (--output-format stream-json): step_update & result events
  if (obj.event === "step_update" && obj.step_update) {
    const st = obj.step_update;
    if (st.step_type === "agent_response") {
      if (st.text_delta) {
        assistantDelta = st.text_delta;
        events.push({
          itemId: `${turnId}_msg`,
          itemType: "message_delta",
          status: st.state === "DONE" ? "completed" : "inProgress",
          title: "Assistant response",
          detailText: st.text_delta,
          appendDelta: true,
        });
      }
      pushUsageEvent(events, turnId, st.usage);
    } else if (st.thought_delta) {
      events.push({
        itemId: `${turnId}_think`,
        itemType: "reasoning",
        status: st.state === "DONE" ? "completed" : "inProgress",
        title: "Thinking",
        detailText: st.thought_delta,
        appendDelta: true,
      });
    } else if (st.tool_name) {
      events.push({
        itemId: `${turnId}_tool_${st.step_index ?? seq}`,
        itemType: classifyToolType(st.tool_name),
        status: st.state === "DONE" ? "completed" : "inProgress",
        title: st.tool_name,
        detailText: st.text_delta ?? "",
      });
    }
    return {
      ...(nativeSessionId ? { nativeSessionId } : {}),
      ...(assistantDelta !== undefined ? { assistantDelta } : {}),
      events,
    };
  }

  if (obj.event === "result" && agyResultObj) {
    if (typeof agyResultObj.response === "string" && agyResultObj.response.trim().length > 0) {
      finalAssistantText = agyResultObj.response.trim();
      events.push({
        itemId: `${turnId}_msg`,
        itemType: "message_delta",
        status: "completed",
        title: "Assistant response",
        detailText: finalAssistantText,
        appendDelta: false,
      });
    }
    pushUsageEvent(events, turnId, agyResultObj.usage);
    return {
      ...(nativeSessionId ? { nativeSessionId } : {}),
      ...(finalAssistantText !== undefined ? { finalAssistantText } : {}),
      events,
    };
  }

  // 2. Pi (--mode json): message_update & message_end / turn_end
  if (obj.type === "message_update" && obj.assistantMessageEvent) {
    const ame = obj.assistantMessageEvent;
    if (ame.type === "thinking_delta" && ame.delta) {
      events.push({
        itemId: `${turnId}_think`,
        itemType: "reasoning",
        status: "inProgress",
        title: "Reasoning",
        detailText: ame.delta,
        appendDelta: true,
      });
    } else if (ame.type === "text_delta" && ame.delta) {
      assistantDelta = ame.delta;
      events.push({
        itemId: `${turnId}_msg`,
        itemType: "message_delta",
        status: "inProgress",
        title: "Assistant response",
        detailText: ame.delta,
        appendDelta: true,
      });
    }
    pushUsageEvent(events, turnId, obj.usage);
    return {
      ...(nativeSessionId ? { nativeSessionId } : {}),
      ...(assistantDelta !== undefined ? { assistantDelta } : {}),
      events,
    };
  }

  if ((obj.type === "message_end" || obj.type === "turn_end") && typeof obj.message === "object" && obj.message?.role === "assistant") {
    const msgObj = obj.message;
    if (Array.isArray(msgObj.content)) {
      const textParts: Array<string> = [];
      for (const blk of msgObj.content) {
        if (blk.type === "thinking" && blk.thinking) {
          events.push({
            itemId: `${turnId}_think`,
            itemType: "reasoning",
            status: "completed",
            title: blk.thinking.slice(0, 80).replace(/\s+/g, " "),
            detailText: blk.thinking,
            appendDelta: false,
          });
        } else if (blk.type === "text" && blk.text) {
          textParts.push(blk.text);
        }
      }
      if (textParts.length > 0) {
        finalAssistantText = textParts.join("").trim();
        events.push({
          itemId: `${turnId}_msg`,
          itemType: "message_delta",
          status: "completed",
          title: "Assistant response",
          detailText: finalAssistantText,
          appendDelta: false,
        });
      }
    }
    pushUsageEvent(events, turnId, msgObj.usage ?? obj.usage);
    return {
      ...(nativeSessionId ? { nativeSessionId } : {}),
      ...(finalAssistantText !== undefined ? { finalAssistantText } : {}),
      events,
    };
  }

  // 3. Claude stream-json "assistant" message with content blocks (thinking, tool_use, text)
  if (obj.type === "assistant" && typeof obj.message === "object" && obj.message && Array.isArray(obj.message.content)) {
    for (const [i, blk] of obj.message.content.entries()) {
      if (blk.type === "thinking" && blk.thinking) {
        events.push({
          itemId: `${turnId}_think_${seq}_${i}`,
          itemType: "reasoning",
          status: "completed",
          title: blk.thinking.slice(0, 80).replace(/\s+/g, " "),
          detailText: blk.thinking,
        });
      } else if (blk.type === "tool_use" && blk.name) {
        const inputObj = blk.input ?? {};
        const cmd = typeof inputObj.command === "string" ? inputObj.command : "";
        const filePath = typeof inputObj.file_path === "string" ? inputObj.file_path : typeof inputObj.path === "string" ? inputObj.path : "";
        events.push({
          itemId: blk.id || `${turnId}_tool_${seq}_${i}`,
          itemType: classifyToolType(blk.name),
          status: "inProgress",
          title: cmd || filePath || blk.name,
          detailText: JSON.stringify(inputObj, null, 2),
          payloadJson: JSON.stringify({ tool: blk.name, command: cmd || undefined, filePath: filePath || undefined }),
        });
      } else if (blk.type === "text" && blk.text) {
        finalAssistantText = blk.text;
        events.push({
          itemId: `${turnId}_msg`,
          itemType: "message_delta",
          status: "inProgress",
          title: "Assistant response",
          detailText: blk.text,
          appendDelta: false,
        });
      }
    }
    pushUsageEvent(events, turnId, obj.message.usage);
  }

  // 4. Claude stream-json "result" or top-level usage event. An error result
  //    (is_error) is a failed turn, never the assistant's answer.
  if (obj.type === "result" && obj.is_error === true) {
    const text = typeof obj.result === "string" ? obj.result.trim() : "";
    const rawErr = text || `Agent turn failed (${obj.subtype ?? "error"})`;
    const limited = isRateLimitMsg(rawErr);
    events.push({
      itemId: `${turnId}_err_${seq}`,
      itemType: "dynamic_tool_call",
      status: "failed",
      title: limited ? "Provider quota / rate limit" : "Agent error",
      detailText: rawErr,
    });
    pushUsageEvent(events, turnId, obj.usage);
    return {
      ...(nativeSessionId ? { nativeSessionId } : {}),
      errorMessage: rawErr,
      turnFailed: true,
      ...(limited ? { rateLimited: true } : {}),
      events,
    };
  }
  if (obj.type === "result") {
    if (typeof obj.result === "string" && obj.result.trim().length > 0) {
      finalAssistantText = obj.result.trim();
      events.push({
        itemId: `${turnId}_msg`,
        itemType: "message_delta",
        status: "completed",
        title: "Assistant response",
        detailText: finalAssistantText,
        appendDelta: false,
      });
    }
    pushUsageEvent(events, turnId, obj.usage);
  } else if (obj.type === "turn.completed") {
    pushUsageEvent(events, turnId, obj.usage);
  }

  // 5. Codex exec --json events (item.completed / item.started). Codex restarts item ids
  //    (item_0, item_1, ...) in every run, so they are scoped to the turn.
  if ((obj.type === "item.completed" || obj.type === "item.started") && obj.item) {
    const it = obj.item;
    const status = obj.type === "item.completed" ? "completed" : "inProgress";
    if (it.type === "agent_message" && it.text) {
      finalAssistantText = it.text;
      events.push({
        itemId: it.id ? `${turnId}_${it.id}` : `${turnId}_msg`,
        itemType: "message_delta",
        status,
        title: "Assistant response",
        detailText: it.text,
        appendDelta: false,
      });
    } else if (it.type === "reasoning" && it.text) {
      events.push({
        itemId: it.id ? `${turnId}_${it.id}` : `${turnId}_reason_${seq}`,
        itemType: "reasoning",
        status,
        title: it.text.slice(0, 80).replace(/\s+/g, " "),
        detailText: it.text,
      });
    } else if (it.type === "command_execution") {
      events.push({
        itemId: it.id ? `${turnId}_${it.id}` : `${turnId}_cmd_${seq}`,
        itemType: "command_execution",
        status,
        title: it.command || "command",
        detailText: it.aggregated_output || "",
        payloadJson: JSON.stringify({ command: it.command ?? "", exitCode: it.exit_code ?? 0 }),
      });
    }
  }

  // 6. Generic delta fallback
  if (events.length === 0) {
    const rawDelta =
      typeof obj.delta === "string"
        ? obj.delta
        : typeof obj.delta === "object" && obj.delta
          ? obj.delta.text ?? obj.delta.thinking
          : obj.text;
    if (typeof rawDelta === "string" && rawDelta.length > 0) {
      const isThinking = typeof obj.delta === "object" && obj.delta !== null && Boolean(obj.delta.thinking);
      if (isThinking) {
        events.push({
          itemId: `${turnId}_think_${seq}`,
          itemType: "reasoning",
          status: "inProgress",
          title: "Reasoning",
          detailText: rawDelta,
          appendDelta: true,
        });
      } else {
        assistantDelta = rawDelta;
        events.push({
          itemId: `${turnId}_msg`,
          itemType: "message_delta",
          status: "inProgress",
          title: "Assistant response",
          detailText: rawDelta,
          appendDelta: true,
        });
      }
    }
  }

  return {
    ...(nativeSessionId ? { nativeSessionId } : {}),
    ...(assistantDelta !== undefined ? { assistantDelta } : {}),
    ...(finalAssistantText !== undefined ? { finalAssistantText } : {}),
    ...(errorMessage !== undefined ? { errorMessage } : {}),
    ...(rateLimited ? { rateLimited: true } : {}),
    events,
  };
};
