import { Schema } from "effect";
import {
  ArtifactSchema,
  AskWaitInputSchema,
  FinishRunInputSchema,
  FinishStepInputSchema,
  LeaveRunInputSchema,
  OpenRunInputSchema,
  StartStepInputSchema,
  StopStepInputSchema,
} from "@factorify/sdk/protocol";
import { WorkerClaimInputSchema, WorkerCompleteInputSchema, WorkerHeartbeatInputSchema, WorkerRegisterInputSchema, WorkerRenewLeaseInputSchema } from "../schemas";
import { contract } from "./contract";

const WorkerIdInput = Schema.Struct({ workerId: Schema.String });

export const listWorkers = contract({
  id: "workers.list",
  summary: "List every registered worker with its status, its capacity and the runs it holds. Callable by a worker or an operator.",
  auth: "tailscale-operator",
  alsoFor: "workers",
  http: { method: "GET", path: "/v1/workers" },
  input: Schema.Struct({}),
});

export const registerWorker = contract({
  id: "workers.register",
  summary: "Register a worker (or refresh its registration) with its host, capabilities and concurrency.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/register" },
  input: WorkerRegisterInputSchema,
});

export const heartbeatWorker = contract({
  id: "workers.heartbeat",
  summary: "Record a worker's liveness, in-flight count and free resources.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/:workerId/heartbeat" },
  input: Schema.Struct({ ...WorkerHeartbeatInputSchema.fields, ...WorkerIdInput.fields }),
});

export const renewWorkerLease = contract({
  id: "workers.renewLease",
  summary:
    "Extend a worker's lease on the run it is executing; a stale attempt does not renew. The answer carries the granted TTL, the new expiry and whether the run's cancellation was requested.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/:workerId/renew-lease" },
  input: Schema.Struct({ ...WorkerRenewLeaseInputSchema.fields, ...WorkerIdInput.fields }),
});

export const drainWorker = contract({
  id: "workers.drain",
  summary: "Stop a worker taking new runs; it finishes its in-flight work. Callable by the worker or an operator.",
  auth: "tailscale-operator",
  alsoFor: "workers",
  http: { method: "POST", path: "/v1/workers/:workerId/drain" },
  input: WorkerIdInput,
});

export const resumeWorker = contract({
  id: "workers.resume",
  summary: "Undo a drain: the worker takes runs again. Answers its status, as one that went away stays offline. Callable by the worker or an operator.",
  auth: "tailscale-operator",
  alsoFor: "workers",
  http: { method: "POST", path: "/v1/workers/:workerId/resume" },
  input: WorkerIdInput,
});

export const deregisterWorker = contract({
  id: "workers.deregister",
  summary: "Remove a worker after a graceful shutdown, releasing any runs it still held.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/:workerId/deregister" },
  input: WorkerIdInput,
});

export const claimRun = contract({
  id: "workers.claim",
  summary: "Lease the next runnable job to a worker, within the daily spend cap; the job is null when none is ready.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/:workerId/claim" },
  input: Schema.Struct({ ...WorkerClaimInputSchema.fields, ...WorkerIdInput.fields }),
});

export const completeStage = contract({
  id: "workers.complete",
  summary: "Give a claimed run back outside its workflow: the worker stopped the attempt, or could not start it. Reports the failure and any money still owed, and records a span.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/:workerId/complete" },
  input: Schema.Struct({ ...WorkerCompleteInputSchema.fields, ...WorkerIdInput.fields }),
});

export const openRun = contract({
  id: "workers.openRun",
  summary: "Read what a worker needs to carry out the typed workflow of a run it claimed: its input, and every entry already finished.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/:workerId/open-run" },
  input: Schema.Struct({ ...OpenRunInputSchema.fields, ...WorkerIdInput.fields }),
});

export const startStep = contract({
  id: "workers.startStep",
  summary: "Start a step of a typed workflow: do the work, take the outcome it already has, or stop because the run is being cancelled.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/:workerId/start-step" },
  input: Schema.Struct({ ...StartStepInputSchema.fields, ...WorkerIdInput.fields }),
});

export const finishStep = contract({
  id: "workers.finishStep",
  summary: "Save how a step of a typed workflow ended, with its cost, score and file; a retryable failure is not saved while the run has attempts left.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/:workerId/finish-step" },
  input: Schema.Struct({ ...FinishStepInputSchema.fields, ...WorkerIdInput.fields }),
});

export const stopStep = contract({
  id: "workers.stopStep",
  summary: "Record what a step of a typed workflow had cost when it was stopped before it ended; it keeps no outcome.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/:workerId/stop-step" },
  input: Schema.Struct({ ...StopStepInputSchema.fields, ...WorkerIdInput.fields }),
});

export const recordFile = contract({
  id: "workers.recordFile",
  summary: "Record a file that a step published where the control plane can read it: in the artifacts folder or in R2. Telling it again changes nothing.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/:workerId/record-file" },
  input: Schema.Struct({ runId: Schema.String, attempt: Schema.Number, ...ArtifactSchema.fields, ...WorkerIdInput.fields }),
});

export const askWait = contract({
  id: "workers.askWait",
  summary: "Start a review, timer, signal or child run of a typed workflow, or read its answer; asking again changes nothing.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/:workerId/ask-wait" },
  input: Schema.Struct({ ...AskWaitInputSchema.fields, ...WorkerIdInput.fields }),
});

export const leaveRun = contract({
  id: "workers.leaveRun",
  summary: "Let go of a run whose workflow waits, needs another worker, or must retry a step.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/:workerId/leave-run" },
  input: Schema.Struct({ ...LeaveRunInputSchema.fields, ...WorkerIdInput.fields }),
});

export const finishRun = contract({
  id: "workers.finishRun",
  summary: "End a run with what its typed workflow returned, or failed with.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/:workerId/finish-run" },
  input: Schema.Struct({ ...FinishRunInputSchema.fields, ...WorkerIdInput.fields }),
});

export const workerContracts = [listWorkers, registerWorker, heartbeatWorker, renewWorkerLease, drainWorker, resumeWorker, deregisterWorker, claimRun, completeStage, openRun, startStep, finishStep, stopStep, recordFile, askWait, leaveRun, finishRun] as const;