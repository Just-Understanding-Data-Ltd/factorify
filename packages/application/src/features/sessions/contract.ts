import { AgentSessionSchema, SessionUpsertInputSchema } from "@domains/agents/api";
import { Schema } from "effect";
import { contract, QueryText, WRITE_IDEMPOTENT } from "../../platform/contract";

const NullableText = Schema.NullOr(Schema.String);
const NullableNumber = Schema.NullOr(Schema.Finite);

/** An older control plane tells only what the session itself says. */
const ListedSessionSchema = Schema.Struct({
  ...AgentSessionSchema.fields,
  run_title: Schema.optionalKey(NullableText.annotate({ description: "What its run makes. Null when it is of no run, or that is gone." })),
  run_status: Schema.optionalKey(NullableText.annotate({ description: "How its run stands. Null as `run_title` is." })),
  worked_ms: Schema.optionalKey(NullableNumber.annotate({ description: "How long the agent worked on its answers so far. Null before the first." })),
  working_since: Schema.optionalKey(
    NullableText.annotate({ description: "Since when it works on the next answer. It stays after a worker that stopped in the middle, so see `run_status` too." }),
  ),
  used_tokens: Schema.optionalKey(NullableNumber.annotate({ description: "How much the agent said last that it has in mind. Null when it never said." })),
  max_tokens: Schema.optionalKey(NullableNumber.annotate({ description: "How much it can have in mind. Null when it never said." })),
}).annotate({ identifier: "ListedAgentSession" });

export const listSessions = contract({
  id: "sessions.list",
  summary: "List agent sessions, optionally for one run, each with what its run makes and how long the agent worked.",
  auth: "tailscale-operator",
  alsoFor: "workers",
  http: { method: "GET", path: "/v1/sessions" },
  input: Schema.Struct({ runId: QueryText("Only the sessions of this run.") }),
  output: Schema.Struct({ sessions: Schema.Array(ListedSessionSchema) }),
});

export const upsertSession = contract({
  id: "sessions.upsert",
  summary: "Record or update an agent session a worker opened, with the agent's own id for it.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/sessions" },
  input: SessionUpsertInputSchema,
  output: Schema.Struct({ ok: Schema.Literal(true), sessionId: Schema.String }),
  effects: WRITE_IDEMPOTENT,
});

export const getSession = contract({
  id: "sessions.get",
  summary: "Read an agent session.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/sessions/:sessionId" },
  input: Schema.Struct({ sessionId: Schema.String }),
  output: Schema.Struct({ session: AgentSessionSchema }),
});

export const contracts = [listSessions, upsertSession, getSession] as const;
