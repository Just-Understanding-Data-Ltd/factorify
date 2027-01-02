import {
  findRunSession,
  insertAgentMessage,
  lastTurnIndex,
  latestRunSession,
  openRunSession,
  reactivateSession,
  sessionOfTurn,
} from "@domains/agents";
import { planRunReset, PROPOSAL_FACTORY_ID, resolveRunAttachments, SUPERVISOR_FACTORY_ID } from "@domains/factory-runs";
import { currentProtocol } from "@factorify/provider-registry/catalog";
import { type ControlPlaneError, type ControlPlaneSqlite, inTransaction, newHexId, refuse } from "@factorify/runtime";
import type { RunResumeInput } from "../platform/schemas-execution";
import { resetRun } from "./reset-run";

type ResumeParams = RunResumeInput & { readonly runId: string; readonly invalidateDownstream: boolean };

/** Explicit session outcome for a resumed run: no turn, reactivated existing session, or newly opened session. */
export type ResumeSessionOutcome =
  | { readonly _tag: "none" }
  | {
      readonly _tag: "active";
      readonly sessionId: string;
      readonly parentSessionId: string | null;
      readonly nativeSessionId: string;
      readonly forkedFromTurn: number | null;
      readonly messageId: string | null;
    };

const refusalForBuiltInFactory = (factoryId: string, runId: string): ControlPlaneError | undefined => {
  if (factoryId === PROPOSAL_FACTORY_ID) {
    return refuse("conflict", `Run "${runId}" is a GEPA proposal, which is never resumed: that would pay for it again outside the daily limit. Ask for a new one`);
  }
  if (factoryId === SUPERVISOR_FACTORY_ID) {
    return refuse("conflict", `Run "${runId}" is a supervisor at work, which is never resumed. Ask it to look again, which goes on with the same conversation`);
  }
  return undefined;
};

/** Open or reactivate a multimodal session for a resumed run and insert the operator's message when given. */
const applyResumeSession = (
  tx: ControlPlaneSqlite,
  input: {
    readonly params: ResumeParams;
    readonly toStage: string;
    readonly mode: "resume" | "fork";
    readonly resolvedAttachments: ReadonlyArray<object>;
    readonly at: string;
  },
): ResumeSessionOutcome => {
  const { params, toStage, mode, resolvedAttachments, at } = input;
  const promptText = params.prompt?.trim() ?? "";
  const hasMultimodalTurn = promptText.length > 0 || resolvedAttachments.length > 0 || mode === "fork" || Boolean(params.sessionId);
  if (!hasMultimodalTurn) return { _tag: "none" };

  const existing = params.sessionId
    ? findRunSession(tx, params.runId, params.sessionId)
    : latestRunSession(tx, params.runId, toStage);

  const protocol = params.protocol ?? existing?.protocol ?? "claude-agent-rpc";
  const isSameAgent = existing !== undefined && existing.protocol === currentProtocol(protocol);
  const providerId = params.providerId || (isSameAgent ? existing.provider_id : "agent-bridge");

  const session =
    existing !== undefined && mode === "resume"
      ? (() => {
          reactivateSession(tx, existing.session_id, at);
          return {
            sessionId: existing.session_id,
            parentSessionId: null,
            nativeSessionId: existing.native_session_id,
            forkedFromTurn: null,
          };
        })()
      : (() => {
          const forkedFromTurn =
            mode === "fork"
              ? (params.forkFromTurn ?? (existing && lastTurnIndex(tx, params.runId, existing.session_id)) ?? existing?.forked_from_turn ?? 0)
              : null;
          const parentSessionId =
            mode === "fork" && existing !== undefined && forkedFromTurn !== null
              ? sessionOfTurn(tx, params.runId, existing.session_id, forkedFromTurn)
              : null;
          const sessionId = newHexId("ses");
          openRunSession(tx, {
            sessionId,
            runId: params.runId,
            stageId: toStage,
            protocol,
            providerId,
            nativeSessionId: "",
            parentSessionId,
            forkedFromTurn,
            at,
          });
          return { sessionId, parentSessionId, nativeSessionId: "", forkedFromTurn };
        })();

  const messageId =
    promptText.length > 0 || resolvedAttachments.length > 0
      ? (() => {
          const nextTurn =
            mode === "fork" && session.forkedFromTurn !== null
              ? session.forkedFromTurn + 1
              : (lastTurnIndex(tx, params.runId, session.sessionId) ?? -1) + 1;
          const id = newHexId("msg");
          insertAgentMessage(tx, {
            id,
            session_id: session.sessionId,
            run_id: params.runId,
            stage_id: toStage,
            turn_index: nextTurn,
            role: "user",
            mode,
            content_text: promptText,
            attachments_json: JSON.stringify(resolvedAttachments),
            metadata_json: JSON.stringify({ note: params.note || null, forkedFromTurn: session.forkedFromTurn }),
            created_at: at,
          });
          return id;
        })()
      : null;

  return { _tag: "active", ...session, messageId };
};

/** Without a `fromStage` the run carries on where it failed. */
export const resumeRunFromStage = (db: ControlPlaneSqlite, params: ResumeParams) =>
  inTransaction(db, (tx) => {
    const ts = new Date().toISOString();
    const planned = planRunReset(tx, { runId: params.runId, toStage: params.fromStage, invalidateDownstream: params.invalidateDownstream });
    if (!planned.ok) return refuse(planned.code, planned.message);
    const { toStage } = planned.plan;

    const factoryStop = refusalForBuiltInFactory(planned.plan.factoryId, params.runId);
    if (factoryStop !== undefined) return factoryStop;

    const resolved = resolveRunAttachments(tx, params.runId, params.attachmentIds ?? [], "resume");
    if (!resolved.ok) return refuse("bad_request", resolved.message);
    const resolvedAttachments = resolved.attachments;

    const mode = params.mode ?? "resume";
    const resetEvents = resetRun(tx, planned.plan, {
      mode,
      actor: "operator",
      at: ts,
      note: params.note?.trim() || params.prompt?.trim() || (params.fromStage === undefined ? undefined : ""),
      set: { priority: "high" },
    });
    if ("code" in resetEvents) return resetEvents;

    const session = applyResumeSession(tx, { params, toStage, mode, resolvedAttachments, at: ts });
    return {
      runId: params.runId,
      fromStage: toStage,
      status: "queued" as const,
      mode,
      sessionId: session._tag === "active" ? session.sessionId : null,
      parentSessionId: session._tag === "active" ? session.parentSessionId : null,
      nativeSessionId: session._tag === "active" ? session.nativeSessionId : null,
      messageId: session._tag === "active" ? session.messageId : null,
      attachmentCount: resolvedAttachments.length,
      resetEvents,
    };
  });
