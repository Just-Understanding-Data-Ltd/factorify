import {
  findRunSession,
  insertAgentMessage,
  lastTurnIndex,
  latestRunSession,
  openRunSession,
  reactivateSession,
  sessionOfTurn,
} from "@domains/agents";
import { CLEANUP_FACTORIES, planRunReset, PROPOSAL_FACTORY_ID, resolveRunAttachments, SUPERVISOR_FACTORY_ID } from "@domains/factory-runs";
import { currentProtocol } from "@factorify/provider-registry/catalog";
import { type ControlPlaneSqlite, inTransaction, newHexId, refuse } from "@factorify/runtime";
import type { RunResumeInput } from "../platform/schemas-execution";
import { resetRun } from "./reset-run";

/** Without a `fromStage` the run carries on where it failed. */
export const resumeRunFromStage = (
  db: ControlPlaneSqlite,
  params: RunResumeInput & { readonly runId: string; readonly invalidateDownstream: boolean },
) =>
  inTransaction(db, (tx) => {
    const ts = new Date().toISOString();
    // Re-queueing a run a worker holds lets a second worker claim it while the first is
    // still running, which pays for the same paid steps twice: the plan refuses it.
    const planned = planRunReset(tx, { runId: params.runId, toStage: params.fromStage, invalidateDownstream: params.invalidateDownstream });
    if (!planned.ok) return refuse(planned.code, planned.message);
    const { toStage } = planned.plan;
    // It would pay again outside the limits on proposals, and its answer is looked at only once.
    if (planned.plan.factoryId === PROPOSAL_FACTORY_ID) {
      return refuse("conflict", `Run "${params.runId}" is a GEPA proposal, which is never resumed: that would pay for it again outside the daily limit. Ask for a new one`);
    }
    // Its news would be old by now, and what it did since was done already.
    if (planned.plan.factoryId === SUPERVISOR_FACTORY_ID) {
      return refuse("conflict", `Run "${params.runId}" is a supervisor at work, which is never resumed. Ask it to look again, which goes on with the same conversation`);
    }
    // Its plan and its permission to remove are as they were when it started, and config.toml may say otherwise by now.
    if (CLEANUP_FACTORIES.some((factoryId) => factoryId === planned.plan.factoryId)) {
      return refuse("conflict", `Run "${params.runId}" is a clean-up, which is never resumed: it would remove with the rules and the permission it started with. Ask for a new one with cleanups.start`);
    }

    const resolved = resolveRunAttachments(tx, params.runId, params.attachmentIds ?? [], "resume");
    if (!resolved.ok) return refuse("bad_request", resolved.message);
    const resolvedAttachments = resolved.attachments;

    const mode = params.mode ?? "resume";
    // The reset is the transaction's first write, so a refusal leaves nothing behind.
    const resetEvents = resetRun(tx, planned.plan, {
      mode,
      actor: "operator",
      at: ts,
      // The step a workflow goes back to is given what the operator asked for; naming a step is
      // asking for it again, with or without a note.
      note: params.note?.trim() || params.prompt?.trim() || (params.fromStage === undefined ? undefined : ""),
      set: { priority: "high" },
    });
    if ("code" in resetEvents) return resetEvents;

    const hasMultimodalTurn = Boolean(params.prompt?.trim()) || resolvedAttachments.length > 0 || mode === "fork" || Boolean(params.sessionId);

    let sessionId: string | null = null;
    let parentSessionId: string | null = null;
    let nativeSessionId: string | null = null;
    let forkedFromTurn: number | null = null;
    let messageId: string | null = null;

    if (hasMultimodalTurn) {
      const existingSession = params.sessionId
        ? findRunSession(tx, params.runId, params.sessionId)
        : latestRunSession(tx, params.runId, toStage);

      const protocol = params.protocol ?? existingSession?.protocol ?? "claude-agent-rpc";
      // An account belongs to its agent. Another agent gets the one it has when nobody names any.
      const isSameAgent = existingSession !== undefined && existingSession.protocol === currentProtocol(protocol);
      const providerId = params.providerId || (isSameAgent ? existingSession.provider_id : "agent-bridge");

      if (existingSession && mode === "resume") {
        sessionId = existingSession.session_id;
        nativeSessionId = existingSession.native_session_id;
        reactivateSession(tx, sessionId, ts);
      } else {
        if (mode === "fork") {
          const lastTurn = existingSession && lastTurnIndex(tx, params.runId, existingSession.session_id);
          forkedFromTurn = params.forkFromTurn ?? lastTurn ?? existingSession?.forked_from_turn ?? 0;
          parentSessionId = existingSession ? sessionOfTurn(tx, params.runId, existingSession.session_id, forkedFromTurn) : null;
        }
        sessionId = newHexId("ses");
        nativeSessionId = "";
        openRunSession(tx, {
          sessionId,
          runId: params.runId,
          stageId: toStage,
          protocol,
          providerId,
          nativeSessionId,
          parentSessionId,
          forkedFromTurn,
          at: ts,
        });
      }

      if (params.prompt?.trim() || resolvedAttachments.length > 0) {
        const nextTurn =
          mode === "fork" && forkedFromTurn !== null
            ? forkedFromTurn + 1
            : (lastTurnIndex(tx, params.runId, sessionId) ?? -1) + 1;
        messageId = newHexId("msg");
        insertAgentMessage(tx, {
          id: messageId,
          session_id: sessionId,
          run_id: params.runId,
          stage_id: toStage,
          turn_index: nextTurn,
          role: "user",
          mode,
          content_text: params.prompt?.trim() ?? "",
          attachments_json: JSON.stringify(resolvedAttachments),
          metadata_json: JSON.stringify({ note: params.note || null, forkedFromTurn }),
          created_at: ts,
        });
      }
    }

    return {
      runId: params.runId,
      fromStage: toStage,
      status: "queued" as const,
      mode,
      sessionId,
      parentSessionId,
      nativeSessionId,
      messageId,
      attachmentCount: resolvedAttachments.length,
      resetEvents,
    };
  });
