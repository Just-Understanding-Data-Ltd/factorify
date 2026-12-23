import { Schema } from "effect";
import { SessionUpsertInputSchema } from "../schemas";
import { contract } from "./contract";

export const listSessions = contract({
  id: "sessions.list",
  summary: "List agent sessions, optionally for one run.",
  auth: "tailscale-operator",
  alsoFor: "workers",
  http: { method: "GET", path: "/v1/sessions" },
  input: Schema.Struct({ runId: Schema.optional(Schema.String) }),
});

export const upsertSession = contract({
  id: "sessions.upsert",
  summary: "Record or update an agent session a worker opened.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/sessions" },
  input: SessionUpsertInputSchema,
  effects: { idempotent: true },
});

export const getSession = contract({
  id: "sessions.get",
  summary: "Read an agent session with its thread events.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/sessions/:sessionId" },
  input: Schema.Struct({ sessionId: Schema.String }),
});

export const sessionContracts = [listSessions, upsertSession, getSession] as const;