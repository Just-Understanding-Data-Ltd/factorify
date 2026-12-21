/**
 * Agent sessions: the native agent sessions (ACP, Claude, Codex, pi, OpenAI-compatible) a worker
 * opens for a run's stages, and the thread events each one produced.
 */
import { Effect } from "effect";
import { ControlPlaneError } from "../schemas";
import { fromDomainError, useCase } from "../use-case";
import * as contract from "../catalog/sessions";

export const listSessions = useCase({
  ...contract.listSessions,
  deps: ["agentSessions"],
  run: (deps, { runId }) =>
    deps.agentSessions.list(runId).pipe(
      Effect.mapError(fromDomainError),
      Effect.map((sessions) => ({ sessions })),
    ),
});

export const upsertSession = useCase({
  ...contract.upsertSession,
  deps: ["agentSessions", "instrumentation"],
  run: (deps, input) =>
    Effect.gen(function* () {
      yield* deps.agentSessions.upsert(input).pipe(Effect.mapError(fromDomainError));
      yield* deps.instrumentation.emit({
        eventType: "session_upserted",
        actor: "worker",
        sessionId: input.sessionId,
        ...(input.runId ? { runId: input.runId } : {}),
        ...(input.stageId ? { stageId: input.stageId } : {}),
        payload: { protocol: input.protocol, providerId: input.providerId, status: input.status ?? "active" },
      });
      return { ok: true as const, sessionId: input.sessionId };
    }),
});

export const getSession = useCase({
  ...contract.getSession,
  deps: ["agentSessions"],
  run: (deps, { sessionId }) =>
    Effect.gen(function* () {
      const session = yield* deps.agentSessions.get(sessionId).pipe(Effect.mapError(fromDomainError));
      if (!session) {
        return yield* new ControlPlaneError({ code: "not_found", message: `Session "${sessionId}" not found` });
      }
      const events = yield* deps.agentSessions.listThreadEvents(sessionId).pipe(Effect.mapError(fromDomainError));
      return { session, events };
    }),
});

export const sessionUseCases = [listSessions, upsertSession, getSession] as const;
