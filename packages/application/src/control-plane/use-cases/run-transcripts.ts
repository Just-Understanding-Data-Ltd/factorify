/**
 * Run transcripts: the agent messages and live stream items of a run's sessions, and compacting
 * a session's context. Only the studio worker writes transcript items; an operator's message to
 * the agent goes through `runs.resume`.
 */
import { Effect } from "effect";
import { useCase } from "../use-case";
import * as contract from "../catalog/run-transcripts";
import { fromTranscriptError, requireRun, runMustExist, transcriptFilter } from "./runs";

export const listRunMessages = useCase({
  ...contract.listRunMessages,
  deps: ["agentTranscripts"],
  run: (deps, { runId, ...filter }) =>
    deps.agentTranscripts.listMessages(runId, transcriptFilter(filter)).pipe(
      Effect.mapError(fromTranscriptError),
      Effect.map((messages) => ({ runId, messages })),
    ),
});

export const recordRunMessage = useCase({
  ...contract.recordRunMessage,
  deps: ["execRepo", "agentTranscripts", "instrumentation", "bus"],
  precondition: runMustExist,
  run: (deps, { runId, ...input }) =>
    Effect.gen(function* () {
      const run = yield* requireRun(deps.execRepo, runId);
      const message = yield* deps.agentTranscripts.recordMessage(runId, input).pipe(Effect.mapError(fromTranscriptError));
      yield* deps.instrumentation.emit({
        eventType: "agent_message_recorded",
        actor: input.role === "user" ? "operator" : "agent",
        runId,
        factoryId: run.factory_id,
        stageId: input.stageId,
        sessionId: input.sessionId,
        payload: { messageId: message.id, role: message.role, mode: message.mode, turnIndex: message.turn_index },
      });
      deps.bus.emit("run.message", { runId, sessionId: input.sessionId, messageId: message.id });
      return { ok: true as const, message };
    }),
});

export const listRunStreamItems = useCase({
  ...contract.listRunStreamItems,
  deps: ["agentTranscripts"],
  run: (deps, { runId, ...filter }) =>
    deps.agentTranscripts.listStreamItems(runId, transcriptFilter(filter)).pipe(
      Effect.mapError(fromTranscriptError),
      Effect.map((items) => ({ runId, items })),
    ),
});

export const recordRunStreamItem = useCase({
  ...contract.recordRunStreamItem,
  deps: ["execRepo", "agentTranscripts", "instrumentation", "bus"],
  precondition: runMustExist,
  run: (deps, { runId, ...input }) =>
    Effect.gen(function* () {
      const run = yield* requireRun(deps.execRepo, runId);
      const item = yield* deps.agentTranscripts.upsertStreamItem(runId, input).pipe(Effect.mapError(fromTranscriptError));
      yield* deps.instrumentation.emit({
        eventType: "agent_stream_item",
        actor: `agent:${item.protocol}`,
        runId,
        factoryId: run.factory_id,
        stageId: item.stage_id,
        sessionId: item.session_id,
        payload: { itemId: item.id, itemType: item.item_type, status: item.status, title: item.title },
      });
      deps.bus.emit("agent.stream", {
        runId,
        sessionId: item.session_id,
        stageId: item.stage_id,
        itemId: item.id,
        itemType: item.item_type,
        status: item.status,
        title: item.title,
      });
      return { ok: true as const, item };
    }),
});

export const compactRunSession = useCase({
  ...contract.compactRunSession,
  deps: ["execRepo", "agentTranscripts", "enterpriseRepo", "instrumentation", "bus"],
  precondition: runMustExist,
  run: (deps, { runId, ...input }) =>
    Effect.gen(function* () {
      const run = yield* requireRun(deps.execRepo, runId);
      const out = yield* deps.agentTranscripts.compactSession(runId, input).pipe(Effect.mapError(fromTranscriptError));
      const tokens = {
        beforeTokens: out.beforeTokens,
        afterTokens: out.afterTokens,
        compactedCount: out.compactedCount,
      };
      yield* deps.enterpriseRepo.recordAudit({
        actor: "operator",
        action: "session.compacted",
        resourceType: "session",
        resourceId: out.sessionId,
        detail: { runId, ...tokens },
      });
      yield* deps.instrumentation.emit({
        eventType: "session_compacted",
        actor: "operator",
        runId,
        factoryId: run.factory_id,
        stageId: out.stageId,
        sessionId: out.sessionId,
        payload: tokens,
      });
      deps.bus.emit("agent.stream", {
        runId,
        sessionId: out.sessionId,
        stageId: out.stageId,
        itemId: out.item.id,
        itemType: out.item.item_type,
        status: out.item.status,
        title: out.item.title,
        beforeTokens: out.beforeTokens,
        afterTokens: out.afterTokens,
      });
      return { ok: true as const, ...out };
    }),
});

export const runTranscriptUseCases = [
  listRunMessages,
  recordRunMessage,
  listRunStreamItems,
  recordRunStreamItem,
  compactRunSession,
] as const;
