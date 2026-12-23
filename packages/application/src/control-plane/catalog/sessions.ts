import { AgentSessionSchema } from "@domains/agents/api";
import { Schema } from "effect";
import { SessionUpsertInputSchema } from "../schemas";
import { contract, QueryText, WRITE_IDEMPOTENT } from "./contract";

export const listSessions = contract({
  id: "sessions.list",
  summary: "List agent sessions, optionally for one run.",
  auth: "tailscale-operator",
  alsoFor: "workers",
  http: { method: "GET", path: "/v1/sessions" },
  input: Schema.Struct({ runId: QueryText("Only the sessions of this run.") }),
  output: Schema.Struct({ sessions: Schema.Array(AgentSessionSchema) }),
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
