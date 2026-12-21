/**
 * Workflow signals: named, durable messages to a running workflow. Anyone on the tailnet may send
 * one (a human approval is a signal too); awaiting consumes a buffered signal, so only the worker
 * holding the run's lease for the attempt it names may await. A retried send with the same request
 * id is answered with the first signal and records nothing.
 */
import { Effect } from "effect";
import { useCase } from "../use-case";
import * as contract from "../catalog/workflow-signals";
import { requireRun, runMustExist } from "./runs";

export const listRunSignals = useCase({
  ...contract.listRunSignals,
  deps: ["workflow"],
  run: (deps, { runId }) => deps.workflow.listSignalsForRun(runId).pipe(Effect.map((signals) => ({ runId, signals }))),
});

export const sendRunSignal = useCase({
  ...contract.sendRunSignal,
  deps: ["execRepo", "workflow", "enterpriseRepo", "instrumentation", "bus"],
  precondition: runMustExist,
  run: (deps, { runId, ...input }) =>
    Effect.gen(function* () {
      const run = yield* requireRun(deps.execRepo, runId);
      const { events, ...out } = yield* deps.workflow.sendSignal({
        runId,
        signalName: input.signalName,
        ...(input.payloadJson !== undefined ? { payloadJson: input.payloadJson } : {}),
        ...(input.sender !== undefined ? { sender: input.sender } : {}),
        ...(input.note !== undefined ? { note: input.note } : {}),
        ...(input.stageId !== undefined ? { stageId: input.stageId } : {}),
        ...(input.wakeRun !== undefined ? { wakeRun: input.wakeRun } : {}),
        ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
      });
      if (out.duplicate) return { ok: true as const, ...out };
      // A decision or wake the signal caused committed with it; announce it to live subscribers.
      for (const event of events) deps.instrumentation.announce(event);
      const outcome = {
        signalId: out.signal.id,
        signalName: out.signal.signal_name,
        matchedWaiter: out.matchedWaiter,
        resolvedApprovalId: out.resolvedApprovalId,
        nextRunStatus: out.nextRunStatus,
      };
      yield* deps.enterpriseRepo.recordAudit({
        actor: out.signal.sender,
        action: "workflow.signal.sent",
        resourceType: "run",
        resourceId: runId,
        detail: outcome,
      });
      yield* deps.instrumentation.emit({
        eventType: "workflow_signal_sent",
        actor: out.signal.sender,
        runId,
        factoryId: run.factory_id,
        stageId: out.signal.stage_id ?? run.current_stage,
        payload: outcome,
      });
      deps.bus.emit("workflow.signal", {
        runId,
        signalId: out.signal.id,
        signalName: out.signal.signal_name,
        status: out.signal.status,
        resolvedApprovalId: out.resolvedApprovalId,
        nextRunStatus: out.nextRunStatus,
      });
      return { ok: true as const, ...out };
    }),
});

export const awaitRunSignal = useCase({
  ...contract.awaitRunSignal,
  deps: ["execRepo", "workflow", "instrumentation"],
  precondition: runMustExist,
  run: (deps, { runId, signalName, stageId, workerId, attempt }) =>
    Effect.gen(function* () {
      const run = yield* requireRun(deps.execRepo, runId);
      // Only the worker holding the run's lease for the attempt it names may await (INV-DUR-014).
      const out = yield* deps.workflow.awaitSignal({
        runId,
        signalName,
        ...(stageId ? { stageId } : {}),
        awaiter: { workerId, attempt },
      });
      yield* deps.instrumentation.emit({
        eventType: out.status === "resolved" ? "workflow_signal_consumed" : "workflow_signal_waiting",
        actor: "workflow",
        runId,
        factoryId: run.factory_id,
        stageId: out.signal.stage_id ?? run.current_stage,
        payload: {
          signalId: out.signal.id,
          signalName: out.signal.signal_name,
          status: out.signal.status,
          deferredToken: out.signal.deferred_token,
        },
      });
      return { ok: true as const, ...out };
    }),
});

export const workflowSignalUseCases = [listRunSignals, sendRunSignal, awaitRunSignal] as const;
