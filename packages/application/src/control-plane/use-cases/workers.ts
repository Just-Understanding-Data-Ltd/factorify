/**
 * Workers: registration, liveness, leases, claiming runs and reporting how attempts ended. Every
 * worker RPC needs the worker Bearer token; an operator may also drain a worker from the workbench.
 */
import { Effect, Schema } from "effect";
import { clampLeaseTtlSec, ControlPlaneError } from "../schemas";
import { CallerSchema, fromDomainError, useCase } from "../use-case";
import * as contract from "../catalog/workers";
import { claimLimits } from "../claim-rules";
import type { ClaimSpendLimits } from "../worker-runtime";

export const listWorkers = useCase({
  ...contract.listWorkers,
  deps: ["workerRegistry", "enterpriseRepo"],
  run: (deps) =>
    Effect.gen(function* () {
      const workers = yield* deps.workerRegistry.list().pipe(Effect.mapError(fromDomainError));
      const { runs } = yield* deps.enterpriseRepo.listRunsKeyset({ status: "running", limit: 200 });
      const heldBy = (workerId: string) =>
        runs.filter((run) => run.leased_by_worker === workerId).map(({ id, title, current_stage }) => ({ runId: id, title, step: current_stage }));
      return { workers: workers.map((worker) => ({ ...worker, holds: heldBy(worker.worker_id) })) };
    }),
});

const nameTaken = (workerId: string) =>
  new ControlPlaneError({
    code: "conflict",
    message: `Another process is running as the worker "${workerId}". Stop that one, or give this one a name of its own with --name or FACTORIFY_WORKER_NAME`,
  });

export const registerWorker = useCase({
  ...contract.registerWorker,
  deps: ["workerRegistry", "enterpriseRepo", "instrumentation", "bus", "configStore"],
  run: (deps, { instanceId, ...input }) =>
    Effect.gen(function* () {
      const heardSince = new Date(Date.now() - deps.configStore.getConfig().workers.leaseReclaimTtlSec * 1000).toISOString();
      const registered = yield* deps.workerRegistry
        .register({ ...input, instance: instanceId === undefined ? undefined : { id: instanceId, heardSince } })
        .pipe(Effect.mapError(fromDomainError));
      if (!registered) return yield* nameTaken(input.workerId);
      yield* deps.enterpriseRepo.recordAudit({
        actor: `worker:${input.workerId}`,
        action: "worker.registered",
        resourceType: "worker",
        resourceId: input.workerId,
        detail: { hostSlug: input.hostSlug, capabilities: input.capabilities },
      });
      yield* deps.instrumentation.emit({
        eventType: "worker_registered",
        actor: `worker:${input.workerId}`,
        workerId: input.workerId,
        payload: { hostSlug: input.hostSlug, maxConcurrency: input.maxConcurrency ?? 2 },
      });
      deps.bus.emit("worker.registered", { workerId: input.workerId, hostSlug: input.hostSlug });
      return { ok: true as const, workerId: input.workerId };
    }),
});

export const heartbeatWorker = useCase({
  ...contract.heartbeatWorker,
  deps: ["workerRegistry", "bus"],
  run: (deps, { workerId, instanceId, ...input }) =>
    Effect.gen(function* () {
      const registered = yield* deps.workerRegistry.heartbeat(workerId, input, instanceId).pipe(Effect.mapError(fromDomainError));
      if (!registered) {
        return yield* new ControlPlaneError({
          code: "not_found",
          message: `Worker "${workerId}" not registered; please re-register`,
        });
      }
      const cwnd = input.cwnd ?? 1;
      deps.bus.emit("worker.heartbeat", { workerId, inFlight: input.inFlight, cwnd, ramFreeGb: input.ramFreeGb ?? null });
      return { ok: true as const };
    }),
});

export const renewWorkerLease = useCase({
  ...contract.renewWorkerLease,
  deps: ["execRepo", "instrumentation", "configStore"],
  run: (deps, { workerId, ...input }) =>
    Effect.gen(function* () {
      const leaseTtlSec = clampLeaseTtlSec(input.leaseTtlSec ?? deps.configStore.getConfig().workers.leaseReclaimTtlSec);
      const renewal = yield* deps.execRepo.renewLease(workerId, {
        runId: input.runId,
        attempt: input.attempt,
        leaseTtlSec,
        now: new Date(),
      });
      yield* deps.instrumentation.emit({
        eventType: renewal.renewed ? "worker_lease_renewed" : "worker_lease_lost",
        actor: `worker:${workerId}`,
        workerId,
        runId: input.runId,
        payload: { renewed: renewal.renewed, leaseTtlSec },
      });
      // A pending cancel request tells the worker to stop the attempt and report it (INV-DISPATCH-005).
      return { ok: true as const, renewed: renewal.renewed, leaseTtlSec, leaseExpiresAt: renewal.leaseExpiresAt, cancelRequested: renewal.cancelRequested };
    }),
});

/**
 * The worker token is shared by every worker and the operator CLI, so a drain through it is recorded
 * as the token's, never as the drained worker's own; without it, as the operator's.
 */
const actorOf = (caller: typeof CallerSchema.Type) => (caller === "worker" ? "worker-token" : "operator");

export const drainWorker = useCase({
  ...contract.drainWorker,
  input: Schema.Struct({ ...contract.drainWorker.input.fields, caller: CallerSchema }),
  deps: ["workerRegistry", "enterpriseRepo", "instrumentation", "bus"],
  run: (deps, { workerId, instanceId, caller }) =>
    Effect.gen(function* () {
      const drained = yield* deps.workerRegistry.drain(workerId, instanceId).pipe(Effect.mapError(fromDomainError));
      if (!drained) {
        return yield* new ControlPlaneError({ code: "not_found", message: `Worker "${workerId}" not found` });
      }
      const actor = actorOf(caller);
      yield* deps.enterpriseRepo.recordAudit({ actor, action: "worker.drained", resourceType: "worker", resourceId: workerId });
      yield* deps.instrumentation.emit({ eventType: "worker_drained", actor, workerId });
      deps.bus.emit("worker.draining", { workerId });
      return { ok: true as const, status: "draining" as const };
    }),
});

export const resumeWorker = useCase({
  ...contract.resumeWorker,
  input: Schema.Struct({ ...contract.resumeWorker.input.fields, caller: CallerSchema }),
  deps: ["workerRegistry", "enterpriseRepo", "instrumentation", "bus"],
  run: (deps, { workerId, caller }) =>
    Effect.gen(function* () {
      const status = yield* deps.workerRegistry.resume(workerId).pipe(Effect.mapError(fromDomainError));
      if (status === undefined) {
        return yield* new ControlPlaneError({ code: "not_found", message: `Worker "${workerId}" not found` });
      }
      const actor = actorOf(caller);
      yield* deps.enterpriseRepo.recordAudit({ actor, action: "worker.resumed", resourceType: "worker", resourceId: workerId });
      yield* deps.instrumentation.emit({ eventType: "worker_resumed", actor, workerId });
      deps.bus.emit("worker.resumed", { workerId });
      return { ok: true as const, status };
    }),
});

export const deregisterWorker = useCase({
  ...contract.deregisterWorker,
  deps: ["execRepo", "enterpriseRepo", "instrumentation", "bus", "configStore"],
  run: (deps, { workerId, instanceId }) =>
    Effect.gen(function* () {
      const released = yield* deps.execRepo.deregisterWorker(workerId, deps.configStore.getConfig().retry, new Date(), instanceId);
      if (!released) return yield* nameTaken(workerId);
      // Each released run's transition and attempt events committed with the release.
      for (const event of released.events) deps.instrumentation.announce(event);
      const res = {
        deregistered: workerId,
        releasedRuns: released.requeued,
        deadLetteredRuns: released.deadLettered,
        cancelledRuns: released.cancelled,
      };
      yield* deps.enterpriseRepo.recordAudit({
        actor: `worker:${workerId}`,
        action: "worker.deregistered",
        resourceType: "worker",
        resourceId: workerId,
        detail: res,
      });
      yield* deps.instrumentation.emit({
        eventType: "worker_deregistered",
        actor: `worker:${workerId}`,
        workerId,
        payload: { releasedRuns: res.releasedRuns },
      });
      deps.bus.emit("worker.deregistered", { workerId });
      return { ok: true as const, ...res };
    }),
});

export const claimRun = useCase({
  ...contract.claimRun,
  deps: ["execRepo", "instrumentation", "configStore"],
  run: (deps, { workerId, instanceId, available }) =>
    Effect.gen(function* () {
      const config = deps.configStore.getConfig();
      const { spend, workers } = config;
      const leaseTtlSec = clampLeaseTtlSec(workers.leaseReclaimTtlSec);
      const { claimed, passedOver } = yield* deps.execRepo.claimNextRun(workerId, {
        leaseTtlSec,
        ...claimLimits(config),
        available,
        instanceId,
        now: new Date(),
      });
      // The worker keeps room for a run that it has let others pass for long.
      const waits = passedOver ? { passedOver } : {};
      if (!claimed) return { job: null, ...waits };
      // The run_claimed event (attempt and lease TTL) committed with the claim.
      deps.instrumentation.announce(claimed.event);
      if (!spend.enforced) return { job: claimed.job, leaseTtlSec, ...waits };
      // The worker checks these before each paid call; only it knows what a call will cost.
      const spendLimits: ClaimSpendLimits = {
        perRunMaxMillicents: spend.perRunMaxMillicents,
        allowedBilledProviders: spend.allowedBilledProviders,
        runSpentMillicents: claimed.job.cost_millicents,
      };
      return { job: claimed.job, leaseTtlSec, ...waits, spendLimits };
    }),
});

export const completeStage = useCase({
  ...contract.completeStage,
  deps: ["queueAndon", "runSpans"],
  run: (deps, { workerId, ...input }) =>
    Effect.gen(function* () {
      const out = yield* deps.queueAndon.completeWorkerRun(workerId, input);
      yield* deps.runSpans.record({
        runId: input.runId,
        stageId: input.stageId,
        stageKind: "attempt",
        status: input.ok ? "ok" : "error",
        workerId,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        durationMs: input.durationMs,
        ...(input.costMillicents !== undefined ? { costMillicents: input.costMillicents } : {}),
        metadata: {
          ...(input.providerId ? { providerId: input.providerId } : {}),
          ...(input.rubricScore0to100 !== undefined ? { rubricScore0to100: input.rubricScore0to100 } : {}),
          ...(input.errorSignature ? { errorSignature: input.errorSignature } : {}),
        },
      });
      return { ok: true as const, ...out };
    }),
});

export const openRun = useCase({
  ...contract.openRun,
  deps: ["runWorkflow"],
  run: (deps, { workerId, ...input }) => deps.runWorkflow.open(workerId, input),
});

export const startStep = useCase({
  ...contract.startStep,
  deps: ["runWorkflow"],
  run: (deps, { workerId, ...input }) => deps.runWorkflow.startStep(workerId, input),
});

export const finishStep = useCase({
  ...contract.finishStep,
  deps: ["runWorkflow"],
  run: (deps, { workerId, ...input }) => deps.runWorkflow.finishStep(workerId, input),
});

export const stopStep = useCase({
  ...contract.stopStep,
  deps: ["runWorkflow"],
  run: (deps, { workerId, ...input }) => deps.runWorkflow.stopStep(workerId, input),
});

export const askWait = useCase({
  ...contract.askWait,
  deps: ["runWorkflow"],
  run: (deps, { workerId, ...input }) => deps.runWorkflow.askWait(workerId, input),
});

export const leaveRun = useCase({
  ...contract.leaveRun,
  deps: ["runWorkflow"],
  run: (deps, { workerId, ...input }) => deps.runWorkflow.leave(workerId, input),
});

export const finishRun = useCase({
  ...contract.finishRun,
  deps: ["runWorkflow"],
  run: (deps, { workerId, ...input }) => deps.runWorkflow.finish(workerId, input),
});

export const workerUseCases = [
  listWorkers,
  registerWorker,
  heartbeatWorker,
  renewWorkerLease,
  drainWorker,
  resumeWorker,
  deregisterWorker,
  claimRun,
  completeStage,
  openRun,
  startStep,
  finishStep,
  stopStep,
  askWait,
  leaveRun,
  finishRun,
] as const;
