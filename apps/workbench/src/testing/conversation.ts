/** A conversation with an agent for the tests: who said what, and what the agent did between its messages. */
import type { AgentMessageRow, AgentStreamItemRow, SessionRow } from "../lib/types";

/** `seconds` into the morning on which every one of these takes place. */
export const at = (seconds: number): string => new Date(Date.UTC(2026, 11, 21, 7, 0, 0, seconds * 1000)).toISOString();

export const session = (id: string, over: Partial<SessionRow> = {}): SessionRow => ({
  session_id: id,
  run_id: "run_1",
  stage_id: "draft",
  protocol: "claude-agent-rpc",
  provider_id: "claude",
  native_session_id: "",
  workspace_path: null,
  parent_session_id: null,
  forked_from_turn: null,
  status: "completed",
  created_at: at(0),
  updated_at: at(60),
  ...over,
});

const said = (role: string, mode: string) => (text: string, seconds: number, over: Partial<AgentMessageRow> = {}): AgentMessageRow => ({
  id: `${role}-${seconds}`,
  session_id: "s1",
  run_id: "run_1",
  stage_id: "draft",
  turn_index: seconds,
  role,
  mode,
  content_text: text,
  attachments_json: "[]",
  metadata_json: "{}",
  created_at: at(seconds),
  ...over,
});
/** What a step of the workflow asked, what a person did, what the agent answered, and what the control plane noted. */
export const asked = said("user", "normal");
export const wrote = said("user", "resume");
export const answered = said("assistant", "resume");
export const noted = said("system", "normal");

/** Something an agent did, from one second to another. It still does it when it has no end. */
export const did = (type: string, from: number, to: number | null, over: Partial<AgentStreamItemRow> = {}): AgentStreamItemRow => ({
  id: `${type}-${from}`,
  run_id: "run_1",
  session_id: "s1",
  stage_id: "draft",
  protocol: "claude-agent-rpc",
  turn_index: 0,
  item_type: type,
  status: to === null ? "inProgress" : "completed",
  title: "",
  detail_text: "",
  payload_json: "{}",
  duration_ms: null,
  used_tokens: null,
  max_tokens: null,
  cached_tokens: null,
  reasoning_tokens: null,
  created_at: at(from),
  updated_at: at(to ?? from),
  ...over,
});

/** A tool that the agent called, with what it was given and what came of it. */
export const called = (
  tool: string,
  input: object,
  from: number,
  to: number | null,
  extra: string | Partial<AgentStreamItemRow> = "",
): AgentStreamItemRow => {
  const over = typeof extra === "string" ? { detail_text: extra } : extra;
  return did("mcp_tool_call", from, to, { title: tool, payload_json: JSON.stringify({ tool, input }), detail_text: "", ...over });
};

export const ran = (command: string, from: number, to: number | null, output = "", over: Partial<AgentStreamItemRow> = {}): AgentStreamItemRow =>
  did("command_execution", from, to, { title: command, payload_json: JSON.stringify({ tool: "Bash", input: { command }, command }), detail_text: output, ...over });

export const thought = (text: string, from: number, to: number | null): AgentStreamItemRow => did("reasoning", from, to, { title: text.slice(0, 80), detail_text: text });

/** The place of the turn's answer, which the worker makes before the agent does anything. */
export const answerPlace = (from: number, to: number | null, text = "", over: Partial<AgentStreamItemRow> = {}): AgentStreamItemRow =>
  did("message_delta", from, to, { title: "Assistant response", detail_text: text, ...over });
