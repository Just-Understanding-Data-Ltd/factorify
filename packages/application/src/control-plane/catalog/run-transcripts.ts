import { AgentMessageSchema, AgentStreamItemSchema } from "@domains/agents/api";
import { Schema } from "effect";
import { AgentMessageCreateInputSchema, AgentStreamItemUpsertInputSchema } from "../schemas-execution";
import { contract, QueryText, WRITE } from "./contract";
import { RunIdInput } from "./runs";

const TranscriptQueryInput = Schema.Struct({
  runId: Schema.String,
  sessionId: QueryText("Only those of this agent session."),
  stageId: QueryText("Only those of this step."),
});

export const listRunMessages = contract({
  id: "transcripts.listMessages",
  summary: "List a run's agent messages; a session includes the turns it was forked from.",
  auth: "tailscale-operator",
  alsoFor: "workers",
  http: { method: "GET", path: "/v1/runs/:runId/messages" },
  input: TranscriptQueryInput,
  output: Schema.Struct({ runId: Schema.String, messages: Schema.Array(AgentMessageSchema) }),
});

export const recordRunMessage = contract({
  id: "transcripts.recordMessage",
  summary: "Record one agent message in a run's session transcript.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/runs/:runId/messages", successStatus: 201 },
  input: Schema.Struct({ ...AgentMessageCreateInputSchema.fields, ...RunIdInput.fields }),
  output: Schema.Struct({ ok: Schema.Literal(true), message: AgentMessageSchema }),
  effects: WRITE,
});

export const listRunStreamItems = contract({
  id: "transcripts.listStreamItems",
  summary: "List a run's live agent stream items (reasoning, tool calls, deltas), optionally for one session or step.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/runs/:runId/stream-events" },
  input: TranscriptQueryInput,
  output: Schema.Struct({ runId: Schema.String, items: Schema.Array(AgentStreamItemSchema) }),
});

export const recordRunStreamItem = contract({
  id: "transcripts.recordStreamItem",
  summary: "Create or update a live agent stream item, appending a text delta when asked.",
  details: "The workbench shows it at once.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/runs/:runId/stream-events" },
  input: Schema.Struct({ ...AgentStreamItemUpsertInputSchema.fields, ...RunIdInput.fields }),
  output: Schema.Struct({ ok: Schema.Literal(true), item: AgentStreamItemSchema }),
  effects: WRITE,
});

export const contracts = [listRunMessages, recordRunMessage, listRunStreamItems, recordRunStreamItem] as const;
