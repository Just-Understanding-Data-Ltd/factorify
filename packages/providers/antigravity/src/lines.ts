/** What the lines that agy prints say about a turn. */
import {
  callEvent,
  classifyToolType,
  failureLine,
  lenient,
  type LineEvents,
  messageEvent,
  type NormalizedStreamEvent,
  thoughtEvent,
  type TurnOutput,
  usageEvents,
} from "@factorify/provider-core";
import { Option, Schema } from "effect";

const Usage = Schema.Struct({
  input_tokens: lenient(Schema.Number),
  output_tokens: lenient(Schema.Number),
  thinking_tokens: lenient(Schema.Number),
  cache_read_tokens: lenient(Schema.Number),
  total_tokens: lenient(Schema.Number),
});
const ToolInfo = Schema.Struct({
  parameters: lenient(Schema.Json),
  output: lenient(Schema.String),
  error: lenient(Schema.Struct({ message: lenient(Schema.String) })),
});
const Step = Schema.Struct({
  conversation_id: lenient(Schema.String),
  step_index: lenient(Schema.Number),
  state: lenient(Schema.String),
  step_type: lenient(Schema.String),
  text_delta: lenient(Schema.String),
  thought_delta: lenient(Schema.String),
  tool_name: lenient(Schema.String),
  tool_info: lenient(ToolInfo),
  usage: lenient(Usage),
});
const Result = Schema.Struct({
  conversation_id: lenient(Schema.String),
  status: lenient(Schema.String),
  response: lenient(Schema.String),
  structured_output: lenient(Schema.JsonObject),
  error: lenient(Schema.String),
  usage: lenient(Usage),
});
const Line = Schema.Struct({
  type: lenient(Schema.String),
  event: lenient(Schema.String),
  conversation_id: lenient(Schema.String),
  result: lenient(Result),
  step_update: lenient(Step),
  error: lenient(Schema.Union([Schema.Struct({ message: lenient(Schema.String) }), Schema.String])),
  text: lenient(Schema.String),
  delta: lenient(Schema.String),
  message: lenient(Schema.String),
});

const decodeJson = Schema.decodeOption(Schema.fromJsonString(Schema.Json));
const decodeLine = Schema.decodeUnknownOption(Line);

const usedIn = (turnId: string, usage: typeof Usage.Type | undefined): ReadonlyArray<NormalizedStreamEvent> => {
  if (usage === undefined) return [];
  const { input_tokens: input = 0, output_tokens: output = 0, cache_read_tokens: cachedTokens = 0, thinking_tokens: reasoningTokens } = usage;
  return usageEvents(turnId, { usedTokens: usage.total_tokens ?? input + cachedTokens + output, cachedTokens, reasoningTokens });
};

const readStep = (step: typeof Step.Type, turnId: string, seq: number): LineEvents => {
  const done = step.state === "DONE";
  if (step.step_type === "agent_response") {
    const usage = usedIn(turnId, step.usage);
    return step.text_delta
      ? { assistantDelta: step.text_delta, events: [messageEvent(turnId, step.text_delta, { append: true, done }), ...usage] }
      : { events: usage };
  }
  if (step.thought_delta) return { events: [thoughtEvent(`${turnId}_think`, step.thought_delta, { append: true, done })] };
  if (!step.tool_name) return { events: [] };
  const { tool_name: tool, tool_info: { parameters: input, output, error } = {} } = step;
  const call = { itemId: `${turnId}_tool_${step.step_index ?? seq}`, itemType: classifyToolType(tool), title: tool, tool, input };
  const status = done ? "completed" : step.state === "ERROR" ? "failed" : "inProgress";
  return { events: [callEvent(call, status, output ?? error?.message ?? step.text_delta)] };
};

const readResult = ({ response, structured_output: held, usage: used, status, error }: typeof Result.Type, turnId: string): LineEvents => {
  // Held to a schema, it says each try in its response, also those that did not fit.
  const text = held === undefined ? response?.trim() : JSON.stringify(held);
  const usage = usedIn(turnId, used);
  // Older versions exit 0 after an error, with what had been said as the response.
  const failed = status === "ERROR" ? { turnFailed: true, errorMessage: error || "The agent ended with an error" } : {};
  return text ? { ...failed, finalAssistantText: text, events: [messageEvent(turnId, text, { done: true }), ...usage] } : { ...failed, events: usage };
};

const said = (text: string, turnId: string): LineEvents => ({ assistantDelta: text, events: [messageEvent(turnId, text, { append: true })] });

const read = (line: typeof Line.Type, turnId: string, seq: number): LineEvents => {
  const { type, event, step_update: step, result, error, message, text, delta = text } = line;
  if (type === "error") return failureLine(turnId, seq, (typeof error === "string" ? error : error?.message) || message || "Agent turn failed");
  if (event === "step_update" && step) return readStep(step, turnId, seq);
  if (event === "result" && result) return readResult(result, turnId);
  return delta ? said(delta, turnId) : { events: [] };
};

export const readLine = (text: string, turnId: string, seq: number): TurnOutput => {
  const trimmed = text.trim();
  if (!trimmed) return { events: [] };
  const json = decodeJson(trimmed);
  // Words between its lines are part of the answer.
  if (Option.isNone(json)) return said(`${trimmed}\n`, turnId);
  const line = Option.getOrUndefined(decodeLine(json.value));
  if (line === undefined) return { events: [] };
  const nativeSessionId = line.conversation_id || line.step_update?.conversation_id || line.result?.conversation_id;
  return { ...(nativeSessionId ? { nativeSessionId } : {}), ...read(line, turnId, seq) };
};
