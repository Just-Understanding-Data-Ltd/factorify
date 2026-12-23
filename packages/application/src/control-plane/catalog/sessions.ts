import { Schema } from "effect";
import { SessionUpsertInputSchema } from "../schemas";
import { contract, QueryText, WRITE_IDEMPOTENT } from "./contract";

export const listSessions = contract({
  id: "sessions.list",
  summary: "List agent sessions, optionally for one run.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/sessions" },
  input: Schema.Struct({ runId: QueryText("Only the sessions of this run.") }),
});

export const upsertSession = contract({
  id: "sessions.upsert",
  summary: "Record or update an agent session a worker opened, with the agent's own id for it.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/sessions" },
  input: SessionUpsertInputSchema,
  effects: WRITE_IDEMPOTENT,
});

export const getSession = contract({
  id: "sessions.get",
  summary: "Read an agent session with its thread events.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/sessions/:sessionId" },
  input: Schema.Struct({ sessionId: Schema.String }),
});

export const contracts = [listSessions, upsertSession, getSession] as const;
