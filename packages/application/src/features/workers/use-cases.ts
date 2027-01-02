/**
 * Workers: registration, liveness, leases, claiming runs and reporting how attempts ended. Every
 * worker RPC needs the worker Bearer token; an operator may also drain a worker from the workbench.
 */
import { Effect, Schema } from "effect";
import { heldRuns } from "@domains/factory-runs";
import { clampLeaseTtlSec } from "../../platform/schemas";
import { CallerSchema, refuse, useCase } from "../../platform/use-case";
import * as contract from "./contract";
import { claimLimits } from "../../workflows/claim-rules";
import { pruneRunFiles, recordRunFile } from "../../workflows/run-files";
import { adviseOnRunFolders } from "../../workflows/run-folders";

export const listWorkers = useCase({
  ...contract.listWorkers,
  deps: ["db", "workerRegistry"],
  run: (deps) =>
    Effect.gen(function* () {
      const workers = yield* deps.workerRegistry.list();
      const held = yield* heldRuns(deps.db.orm);
      return { workers: workers.map((worker) => ({ ...worker, holds: held.get(worker.worker_id) ?? [] })) };
    }),
});

const nameTaken = (workerId: string) =>
  refuse("conflict", `Another process is running as the worker "${workerId}". Stop that one, or give this one a name of its own with --name or FACTORIFY_WORKER_NAME`);

export const registerWorker = useCase({
  ...contract.registerWorker,
  deps: ["workerRegistry", "auditLog", "instrumentation", "bus", "configStore", "build"],
  run: (deps, { instanceId, ...input }) =>
    Effect.gen(function* () {
      const heardSince = new Date(Date.now() - deps.configStore.getConfig().workers.leaseReclaimTtlSec * 1000).toISOString();
      const registered = yield* deps.workerRegistry.register({ ...input, instance: instanceId === undefined ? undefined : { id: instanceId, heardSince } });
      if (!registered) return yield* nameTaken(input.workerId);
      yield* deps.auditLog.record({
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
        payload: { hostSlug: input.hostSlug, maxConcurrency: input.maxConcurrency ?? null },
      });
      deps.bus.emit("worker.registered", { workerId: input.workerId, hostSlug: input.hostSlug });
      const warnings = deps.build.verticalProblems;
      return { ok: true as const, workerId: input.workerId, ...(warnings.length === 0 ? {} : { warnings: [...warnings] }) };
    }),
});

export const heartbeatWorker = useCase({
  ...contract.heartbeatWorker,
  deps: ["workerRegistry", "bus"],
  run: (deps, { workerId, instanceId, ...input }) =>
    Effect.gen(function* () {
      const registered = yield* deps.workerRegistry.heartbeat(workerId, input, instanceId);
      if (!registered) {
        return yield* refuse("not_found", `Worker "${workerId}" not registered; please re-register`);
      }
      const cwnd = input.cwnd ?? 1;
      deps.bus.emit("worker.heartbeat", { workerId, inFlight: input.inFlight, cwnd, ramFreeGb: input.ramFreeGb ?? null });
      return { ok: true as const };
    }),
});

export const renewWorkerLease = useCase({
  ...contract.renewWorkerLease,
  deps: ["dispatch", "instrumentation", "configStore"],
  run: (deps, { workerId, ...input }) =>
    Effect.gen(function* () {
      const leaseTtlSec = clampLeaseTtlSec(input.leaseTtlSec ?? deps.configStore.getConfig().workers.leaseReclaimTtlSec);
      const renewal = yield* deps.dispatch.renewLease(workerId, {
        runId: input.runId,
        attempt: input.attempt,
        leaseTtlSec,
        now: new Date(),
      });
      if (!renewal.renewed) {
        yield* deps.instrumentation.emit({ eventType: "worker_lease_lost", actor: `worker:${workerId}`, workerId, runId: input.runId, payload: { leaseTtlSec } });
      }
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
  deps: ["workerRegistry", "auditLog", "instrumentation", "bus"],
  run: (deps, { workerId, instanceId, caller }) =>
    Effect.gen(function* () {
      const drained = yield* deps.workerRegistry.drain(workerId, instanceId);
      if (!drained) {
        return yield* refuse("not_found", `Worker "${workerId}" not found`);
      }
      const actor = actorOf(caller);
      yield* deps.auditLog.record({ actor, action: "worker.drained", resourceType: "worker", resourceId: workerId });
      yield* deps.instrumentation.emit({ eventType: "worker_drained", actor, workerId });
      deps.bus.emit("worker.draining", { workerId });
      return { ok: true as const, status: "draining" as const };
    }),
});

export const resumeWorker = useCase({
  ...contract.resumeWorker,
  input: Schema.Struct({ ...contract.resumeWorker.input.fields, caller: CallerSchema }),
  deps: ["workerRegistry", "auditLog", "instrumentation", "bus"],
  run: (deps, { workerId, caller }) =>
    Effect.gen(function* () {
      const status = yield* deps.workerRegistry.resume(workerId);
      if (status === undefined) {
        return yield* refuse("not_found", `Worker "${workerId}" not found`);
      }
      const actor = actorOf(caller);
      yield* deps.auditLog.record({ actor, action: "worker.resumed", resourceType: "worker", resourceId: workerId });
      yield* deps.instrumentation.emit({ eventType: "worker_resumed", actor, workerId });
      deps.bus.emit("worker.resumed", { workerId });
      return { ok: true as const, status };
    }),
});

export const deregisterWorker = useCase({
  ...contract.deregisterWorker,
  deps: ["dispatch", "auditLog", "instrumentation", "bus", "configStore"],
  run: (deps, { workerId, instanceId }) =>
    Effect.gen(function* () {
      const released = yield* deps.dispatch.deregisterWorker(workerId, deps.configStore.getConfig().retry, new Date(), instanceId);
      if (!released) return yield* nameTaken(workerId);
      // Each released run's transition and attempt events committed with the release.
      for (const event of released.events) deps.instrumentation.announce(event);
      const res = {
        deregistered: workerId,
        releasedRuns: released.requeued,
        deadLetteredRuns: released.deadLettered,
        cancelledRuns: released.cancelled,
      };
      yield* deps.auditLog.record({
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
  deps: ["dispatch", "instrumentation", "configStore"],
  run: (deps, { workerId, instanceId, available, noRoomFor = [] }) =>
    Effect.gen(function* () {
      const config = deps.configStore.getConfig();
      const { spend, workers } = config;
      const leaseTtlSec = clampLeaseTtlSec(workers.leaseReclaimTtlSec);
      const hungAfterSec = workers.hungAfterMin * 60;
      const { claimed, passedOver } = yield* deps.dispatch.claimNextRun(workerId, {
        leaseTtlSec,
        ...claimLimits(config),
        available,
        noRoomFor,
        instanceId,
        now: new Date(),
      });
      // The worker keeps room for a run that it has let others pass for long.
      const waits = passedOver ? { passedOver } : {};
      if (!claimed) return { job: null, ...waits };
      // The run_claimed event (attempt and lease TTL) committed with the claim.
      deps.instrumentation.announce(claimed.event);
      if (!spend.enforced) return { job: claimed.job, leaseTtlSec, hungAfterSec, ...waits };
      // The worker checks these before each paid call; only it knows what a call will cost.
      const spendLimits = {
        perRunMaxMillicents: spend.perRunMaxMillicents,
        allowedBilledProviders: spend.allowedBilledProviders,
        runSpentMillicents: claimed.job.cost_millicents,
      };
      return { job: claimed.job, leaseTtlSec, hungAfterSec, ...waits, spendLimits };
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
        status: "error",
        workerId,
        durationMs: input.durationMs,
        ...(input.costMillicents !== undefined ? { costMillicents: input.costMillicents } : {}),
        metadata: {
          ...(input.providerId ? { providerId: input.providerId } : {}),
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

export const recordFile = useCase({
  ...contract.recordFile,
  deps: ["db", "runArtifacts"],
  run: (deps, file) => Effect.as(recordRunFile(deps, file), { ok: true as const }),
});

export const pruneFiles = useCase({
  ...contract.pruneFiles,
  deps: ["db", "runArtifacts", "artifactsRoot", "r2Config"],
  run: (deps, input) => Effect.map(pruneRunFiles(deps, input), (pruned) => ({ ok: true as const, ...pruned })),
});

export const adviseRunFolders = useCase({
  ...contract.adviseRunFolders,
  deps: ["db", "runArtifacts", "artifactsRoot", "r2Config", "alerts", "bus", "notifier", "configStore"],
  run: (deps, asked) => adviseOnRunFolders(deps, asked, new Date()),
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
  recordFile,
  pruneFiles,
  adviseRunFolders,
  askWait,
  leaveRun,
  finishRun,
] as const;
