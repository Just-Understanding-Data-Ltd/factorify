import { randomUUID } from "node:crypto";
import { Effect, type Schema } from "effect";
import { evaluateApprovalGate, type ApprovalGateConfig, type GateMetricsInput } from "@tx-agent-kit/factories";
import {
  findRunSession,
  insertAgentMessage,
  lastTurnIndex,
  latestRunSession,
  openRunSession,
  reactivateSession,
} from "@tx-agent-kit/agents";
import {
  applyRunReset,
  makeDurableWorkflow,
  planRunReset,
  recordStageOverride,
  resolveRunAttachments,
  scheduleActivity,
  type DurableWorkflowError,
  type SendSignalParams,
  type SignalAwaiter,
  type SignalLimits,
} from "@tx-agent-kit/factory-runs";
import { reactivateQueue, resumeQueueFor } from "@tx-agent-kit/queues";
import { type ApprovalResolveInput, ControlPlaneError } from "./schemas";
import type { SqliteDb } from "./db/sqlite";

const fromWorkflowError = ({ code, message }: DurableWorkflowError) => new ControlPlaneError({ code, message });

/** `signalLimits` reads the configured signal bounds (config [runs]) at each send. */
export const makeSqliteWorkflowOrchestrator = (db: SqliteDb, signalLimits: () => SignalLimits) => {
  const nowIso = () => new Date().toISOString();
  const durable = makeDurableWorkflow(db.orm);

  return {
    listSignalsForRun: (runId: string) => durable.listSignalsForRun(runId).pipe(Effect.mapError(fromWorkflowError)),
    awaitSignal: (params: {
      readonly runId: string;
      readonly signalName: string;
      readonly stageId?: string;
      readonly awaiter: SignalAwaiter;
    }) =>
      durable.awaitSignal(params).pipe(Effect.mapError(fromWorkflowError)),
    sendSignal: (params: Omit<SendSignalParams, "limits">) =>
      durable.sendSignal({ ...params, limits: signalLimits() }).pipe(Effect.mapError(fromWorkflowError)),

    /**
     * Content-addressed durable activity memoization backed by SQLite WAL.
     * Re-running after a crash returns the persisted result without re-executing paid work.
     */
    runDurableActivity: <A, I>(params: {
      readonly runId: string;
      readonly activityName: string;
      readonly idempotencyKey: string;
      readonly result: Schema.Codec<A, I>;
      readonly execute: Effect.Effect<A, ControlPlaneError>;
    }): Effect.Effect<{ readonly value: A; readonly replayed: boolean }, ControlPlaneError> =>
      durable
        .runDurableActivity(params)
        .pipe(Effect.mapError((err) => (err._tag === "DurableWorkflowError" ? fromWorkflowError(err) : err))),

    /**
     * Evaluate a needs_human_approve / auto_approve gate.
     * - auto_approve (passing criteria): resolves immediately without suspending.
     * - needs_human_approve (or fallback): persists a pending DurableDeferred token in approval_gates
     *   and suspends the run at zero worker/GPU cost until resumed via resolveApprovalGate.
     */
    enterApprovalGate: (params: {
      readonly runId: string;
      readonly factoryId: string;
      readonly gateId: string;
      readonly gate: ApprovalGateConfig;
      readonly metrics: GateMetricsInput;
    }) =>
      durable
        .enterApprovalGate({
          runId: params.runId,
          factoryId: params.factoryId,
          gateId: params.gateId,
          verdict: evaluateApprovalGate(params.gate, params.metrics),
        })
        .pipe(Effect.mapError(fromWorkflowError)),

    listPendingApprovals: () => durable.listPendingApprovals().pipe(Effect.mapError(fromWorkflowError)),

    resolveApprovalGate: (approvalId: string, input: ApprovalResolveInput) =>
      durable.resolveApprovalGate(approvalId, input).pipe(Effect.mapError(fromWorkflowError)),

    listJournalForRun: (runId: string) => durable.listJournalForRun(runId).pipe(Effect.mapError(fromWorkflowError)),

    /** What a typed workflow has done and waits for, forgotten entries included. */
    listEntriesForRun: (runId: string) => durable.listEntriesForRun(runId).pipe(Effect.mapError(fromWorkflowError)),

    /** Re-queue sleeping runs whose durable clock is due at `now`, retiring due clocks of runs that moved on. */
    sweepDueDurableClocks: (now: string) => durable.wakeDueClocks({ now }).pipe(Effect.mapError(fromWorkflowError)),

    resumeRunFromStage: (params: {
      readonly runId: string;
      /** Optional for a typed workflow, which otherwise carries on where it failed. */
      readonly fromStage?: string;
      readonly invalidateDownstream?: boolean;
      readonly note?: string;
      readonly nodeInputsJson?: string;
      readonly mode?: "resume" | "fork";
      readonly prompt?: string;
      readonly attachmentIds?: ReadonlyArray<string>;
      readonly sessionId?: string;
      readonly forkFromTurn?: number;
      readonly protocol?: string;
      readonly providerId?: string;
    }) =>
      Effect.gen(function* () {
        const outcome = yield* db.withImmediateTx(() => {
          const ts = nowIso();
          const invalidateDownstream = params.invalidateDownstream ?? true;
          // Re-queueing a run a worker holds lets a second worker claim it while the first is
          // still running, which pays for the same paid steps twice: the plan refuses it.
          const planned = planRunReset(db.orm, { runId: params.runId, toStage: params.fromStage, invalidateDownstream });
          if (!planned.ok) return { kind: planned.code, message: planned.message };
          const { toStage } = planned.plan;

          const resolved = resolveRunAttachments(db.orm, params.runId, params.attachmentIds ?? [], "resume");
          if (!resolved.ok) return { kind: "bad_request" as const, message: resolved.message };
          const resolvedAttachments = resolved.attachments;

          const mode = params.mode ?? "resume";
          // The reset is the transaction's first write, so a refusal leaves nothing behind.
          const reset = applyRunReset(db.orm, planned.plan, {
            mode,
            actor: "operator",
            at: ts,
            // The step a workflow goes back to is given what the operator asked for; naming a step is
            // asking for it again, with or without a note.
            note: params.note?.trim() || params.prompt?.trim() || (params.fromStage === undefined ? undefined : ""),
            set: { queue_id: resumeQueueFor(db.orm, planned.plan.queueId), priority: "high" },
          });
          if (!reset.ok) return { kind: reset.code, message: reset.message };

          const hasMultimodalTurn = Boolean(params.prompt?.trim()) || resolvedAttachments.length > 0 || mode === "fork" || Boolean(params.sessionId);

          let sessionId: string | null = null;
          let parentSessionId: string | null = null;
          let nativeSessionId: string | null = null;
          let parentNativeSessionId: string | null = null;
          let forkedFromTurn: number | null = null;
          let messageId: string | null = null;

          if (hasMultimodalTurn) {
            const existingSession = params.sessionId
              ? findRunSession(db.orm, params.runId, params.sessionId)
              : latestRunSession(db.orm, params.runId, toStage);

            const protocol = params.protocol ?? existingSession?.protocol ?? "claude-agent-rpc";
            const providerId = params.providerId ?? existingSession?.provider_id ?? "agent-bridge";

            if (mode === "fork") {
              parentSessionId = existingSession?.session_id ?? null;
              parentNativeSessionId = existingSession?.native_session_id ?? null;
              const parentLastTurn = parentSessionId ? lastTurnIndex(db.orm, params.runId, parentSessionId) : undefined;
              forkedFromTurn = params.forkFromTurn ?? parentLastTurn ?? 0;
              sessionId = `ses_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
              nativeSessionId = "";
              openRunSession(db.orm, {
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
            } else if (existingSession) {
              sessionId = existingSession.session_id;
              nativeSessionId = existingSession.native_session_id;
              reactivateSession(db.orm, sessionId, ts);
            } else {
              sessionId = `ses_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
              nativeSessionId = "";
              openRunSession(db.orm, {
                sessionId,
                runId: params.runId,
                stageId: toStage,
                protocol,
                providerId,
                nativeSessionId,
                at: ts,
              });
            }

            if (params.prompt?.trim() || resolvedAttachments.length > 0) {
              const nextTurn =
                mode === "fork" && forkedFromTurn !== null
                  ? forkedFromTurn + 1
                  : (lastTurnIndex(db.orm, params.runId, sessionId) ?? -1) + 1;
              messageId = `msg_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
              insertAgentMessage(db.orm, {
                id: messageId,
                session_id: sessionId,
                run_id: params.runId,
                stage_id: toStage,
                turn_index: nextTurn,
                role: "user",
                mode,
                content_text: params.prompt?.trim() ?? "",
                attachments_json: JSON.stringify(resolvedAttachments),
                metadata_json: JSON.stringify({ note: params.note ?? null, forkedFromTurn }),
                created_at: ts,
              });
            }
          }

          const overridePayload =
            params.nodeInputsJson || hasMultimodalTurn
              ? JSON.stringify({
                  resumeMode: mode,
                  note: params.note ?? null,
                  sessionId,
                  parentSessionId,
                  nativeSessionId,
                  parentNativeSessionId,
                  forkedFromTurn,
                  messageId,
                  prompt: params.prompt ?? null,
                  attachments: resolvedAttachments,
                  nodeInputsRaw: params.nodeInputsJson ?? null,
                })
              : null;

          if (overridePayload) {
            recordStageOverride(db.orm, { runId: params.runId, stageId: toStage, inputJson: overridePayload }, ts);
          }

          // A workflow's own journal shows what it does next.
          if (!planned.plan.workflow) {
            scheduleActivity(db.orm, {
              runId: params.runId,
              stageId: toStage,
              activityName: toStage,
              activityKind: hasMultimodalTurn ? "agent" : "activity",
              sessionId,
              inputJson: overridePayload ?? "{}",
              at: ts,
            });
          }

          reactivateQueue(db.orm, planned.plan.queueId, ts);

          return {
            kind: "ok" as const,
            result: {
              runId: params.runId,
              fromStage: toStage,
              status: "queued" as const,
              mode,
              sessionId,
              parentSessionId,
              nativeSessionId,
              messageId,
              attachmentCount: resolvedAttachments.length,
              hasNodeInputs: Boolean(overridePayload),
            },
            resetEvents: [...reset.relatedEvents, reset.event],
          };
        });

        if (outcome.kind !== "ok") return yield* new ControlPlaneError({ code: outcome.kind, message: outcome.message });
        return { ...outcome.result, resetEvents: outcome.resetEvents };
      }),
  };
};

export type SqliteWorkflowOrchestrator = ReturnType<typeof makeSqliteWorkflowOrchestrator>;
