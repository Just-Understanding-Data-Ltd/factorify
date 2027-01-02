import { Schema } from "effect";
import { WorkerHeartbeatInputSchema, WorkerInstanceId, WorkerRegisterInputSchema, WorkerSchema } from "@domains/hosts/api";
import { ClaimSpendLimitsSchema } from "@domains/spend/api";
import { TidyFolderSchema } from "@factorify/config/schema";
import {
  ArtifactSchema,
  AskWaitInputSchema,
  AskWaitReplySchema,
  FinishRunInputSchema,
  FinishRunReplySchema,
  FinishStepInputSchema,
  FinishStepReplySchema,
  LeaveRunInputSchema,
  LeaveRunReplySchema,
  OpenRunInputSchema,
  OpenRunSchema,
  StartStepInputSchema,
  StartStepReplySchema,
  StopStepInputSchema,
  StopStepReplySchema,
} from "@factorify/sdk/protocol";
import {
  RunFields,
  WorkerClaimInputSchema,
  WorkerCompleteInputSchema,
  WorkerRenewLeaseInputSchema,
} from "../../platform/schemas";
import { contract, Done, SPENDS, WRITE } from "../../platform/contract";

const WorkerIdInput = Schema.Struct({ workerId: Schema.String });
const WorkerProcessInput = Schema.Struct({ ...WorkerIdInput.fields, instanceId: WorkerInstanceId });

/** An older control plane says neither what a worker carries nor which runs it holds. */
const ListedWorkerSchema = Schema.Struct({
  ...WorkerSchema.fields,
  load: Schema.optionalKey(WorkerSchema.fields.load),
  holds: Schema.optionalKey(Schema.Array(Schema.Struct({ runId: Schema.String, title: Schema.String, step: Schema.String }))),
});

const NAME_TAKEN = { 409: "Another process is running as this worker" };
const NOT_HELD = { 409: "The worker does not hold this attempt, or its lease has run out" };
const NOT_HELD_OR_TOO_LARGE = { ...NOT_HELD, 413: "The value is too large to keep: publish a file instead" };

export const listWorkers = contract({
  id: "workers.list",
  summary: "List every registered worker with its status, its capacity and the runs it holds.",
  details: "`load` is what the worker last said of its worker queues, processor and GPU, as in its heartbeat, and null when it has said nothing since it started. Shares are from 0 to 1.",
  auth: "tailscale-operator",
  alsoFor: "workers",
  http: { method: "GET", path: "/v1/workers" },
  input: Schema.Struct({}),
  output: Schema.Struct({ workers: Schema.Array(ListedWorkerSchema) }),
});

export const registerWorker = contract({
  id: "workers.register",
  summary: "Register a worker (or refresh its registration) with its host, capabilities and concurrency.",
  details: "Call it at the start, and again only when a heartbeat answers 404. A worker that carries out typed workflows lists them in `workflows`, each as name@version, and is only offered runs of those. `warnings` holds any problems the control plane found when loading its verticals, such as stored arms whose code has drifted.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/register", otherStatuses: NAME_TAKEN },
  input: WorkerRegisterInputSchema,
  output: Schema.Struct({
    ok: Schema.Literal(true),
    workerId: Schema.String,
    warnings: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
  effects: WRITE,
});

export const heartbeatWorker = contract({
  id: "workers.heartbeat",
  summary: "Record a worker's liveness, in-flight count and free resources.",
  details: "Call it every 15 seconds. A worker that is not heard from for `[workers] lease_reclaim_ttl_sec` seconds loses its runs, also when it renews their leases. It answers 404 when the control plane no longer knows the worker, or when another process has its name: the worker then registers again.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/:workerId/heartbeat" },
  input: Schema.Struct({ ...WorkerHeartbeatInputSchema.fields, ...WorkerIdInput.fields }),
  output: Done,
  effects: WRITE,
});

export const renewWorkerLease = contract({
  id: "workers.renewLease",
  summary: "Extend a worker's lease on the run it is executing; a stale attempt does not renew.",
  details: "Without `leaseTtlSec` the lease lasts `[workers] lease_reclaim_ttl_sec` seconds. When `renewed` is false, stop the work at once. When `cancelRequested` is true, stop the step and give the run back with `complete`, which ends it cancelled.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/:workerId/renew-lease" },
  input: Schema.Struct({ ...WorkerRenewLeaseInputSchema.fields, ...WorkerIdInput.fields }),
  output: Schema.Struct({
    ok: Schema.Literal(true),
    renewed: Schema.Boolean,
    leaseTtlSec: Schema.Finite,
    leaseExpiresAt: Schema.NullOr(Schema.String),
    cancelRequested: Schema.Boolean,
  }),
  effects: WRITE,
});

export const drainWorker = contract({
  id: "workers.drain",
  summary: "Stop a worker taking new runs; it finishes its in-flight work.",
  auth: "tailscale-operator",
  alsoFor: "workers",
  http: { method: "POST", path: "/v1/workers/:workerId/drain" },
  input: WorkerProcessInput,
  output: Schema.Struct({ ok: Schema.Literal(true), status: Schema.Literal("draining") }),
  effects: WRITE,
});

export const resumeWorker = contract({
  id: "workers.resume",
  summary: "Undo a drain: the worker takes runs again. Answers its status, as one that went away stays offline.",
  auth: "tailscale-operator",
  alsoFor: "workers",
  http: { method: "POST", path: "/v1/workers/:workerId/resume" },
  input: WorkerIdInput,
  output: Schema.Struct({ ok: Schema.Literal(true), status: WorkerSchema.fields.status }),
  effects: WRITE,
});

export const deregisterWorker = contract({
  id: "workers.deregister",
  summary: "Remove a worker after a graceful shutdown, releasing any runs it still held.",
  details: "Each run goes back on its queue at once, and that attempt does not count towards the attempt limit. A run that somebody asked to cancel ends cancelled instead.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/:workerId/deregister", otherStatuses: NAME_TAKEN },
  input: WorkerProcessInput,
  output: Schema.Struct({
    ok: Schema.Literal(true),
    deregistered: Schema.String,
    releasedRuns: Schema.Finite,
    deadLetteredRuns: Schema.Finite,
    cancelledRuns: Schema.Finite,
  }),
  effects: WRITE,
});

export const claimRun = contract({
  id: "workers.claim",
  summary: "Lease the next runnable job to a worker, within the daily spend cap; the job is null when none is ready.",
  details: "A run goes to one worker only, which has registered its workflow at that version and every capability its next step needs. `leaseTtlSec` says how long the run is leased, counted from when the worker asked: stop it when that has passed without a renewal. `hungAfterSec` is `[workers] hung_after_min`: stop a program of the run that has printed nothing and computed nothing for so long, and none when it is 0. `job` is null when no queue with room has such a run, and when the worker is full, draining or offline. While `[spend] enforced` is on, it is also null once today's billed spend has reached the cap, and `spendLimits` says what the run may spend and has spent, and with which providers: check it before every paid call. `noRoomFor` names sets of capabilities that the worker has room for one by one but not together: no run is given whose next step needs all of one of them. `passedOver` is what the first run in line needs that the worker registered but has no room for: a worker that hears it for long should keep room for that run.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/:workerId/claim", onlyWhileConnected: true },
  input: Schema.Struct({ ...WorkerClaimInputSchema.fields, ...WorkerIdInput.fields }),
  output: Schema.Struct({
    job: Schema.NullOr(Schema.Struct(RunFields)),
    leaseTtlSec: Schema.optionalKey(Schema.Finite),
    hungAfterSec: Schema.optionalKey(Schema.Finite),
    passedOver: Schema.optionalKey(Schema.Array(Schema.String)),
    spendLimits: Schema.optionalKey(ClaimSpendLimitsSchema),
  }),
  effects: WRITE,
});

export const completeStage = contract({
  id: "workers.complete",
  summary: "Give a claimed run back outside its workflow: the worker stopped the attempt, or could not start it. Reports the failure and any money still owed, and records a span.",
  details: "`ok` is always false: a run whose workflow has ended is ended with `finish-run`. A retryable failure puts the run back on its queue while it has attempts left. After `[alerts] andon_consecutive_failures` failures in a row for the same reason an alert is raised, and the queue runs one at a time until a run passes or waits for a person. It never stops by itself.",
  auth: "worker-bearer",
  http: {
    method: "POST",
    path: "/v1/workers/:workerId/complete",
    otherStatuses: NOT_HELD,
  },
  input: Schema.Struct({ ...WorkerCompleteInputSchema.fields, ...WorkerIdInput.fields }),
  output: Schema.Struct({ ok: Schema.Literal(true), status: Schema.String, andonTriggered: Schema.Boolean }),
  effects: WRITE,
});

export const openRun = contract({
  id: "workers.openRun",
  summary: "Read what a worker needs to carry out the typed workflow of a run it claimed: its input, and every entry already finished.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/:workerId/open-run", otherStatuses: NOT_HELD },
  input: Schema.Struct({ ...OpenRunInputSchema.fields, ...WorkerIdInput.fields }),
  output: OpenRunSchema,
  effects: WRITE,
});

export const startStep = contract({
  id: "workers.startStep",
  summary: "Start a step of a typed workflow: do the work, take the outcome it already has, or stop because the run is being cancelled.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/:workerId/start-step", otherStatuses: NOT_HELD },
  input: Schema.Struct({ ...StartStepInputSchema.fields, ...WorkerIdInput.fields }),
  output: StartStepReplySchema,
  effects: WRITE,
});

export const finishStep = contract({
  id: "workers.finishStep",
  summary: "Save how a step of a typed workflow ended, with its cost, score and file; a retryable failure is not saved while the run has attempts left.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/:workerId/finish-step", otherStatuses: NOT_HELD_OR_TOO_LARGE },
  input: Schema.Struct({ ...FinishStepInputSchema.fields, ...WorkerIdInput.fields }),
  output: FinishStepReplySchema,
  effects: WRITE,
});

export const stopStep = contract({
  id: "workers.stopStep",
  summary: "Record what a step of a typed workflow had cost when it was stopped before it ended; it keeps no outcome.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/:workerId/stop-step", otherStatuses: NOT_HELD },
  input: Schema.Struct({ ...StopStepInputSchema.fields, ...WorkerIdInput.fields }),
  output: StopStepReplySchema,
  effects: WRITE,
});

export const recordFile = contract({
  id: "workers.recordFile",
  summary: "Record a file that a step published where the control plane can read it: in the artifacts folder or in R2. Telling it again changes nothing.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/:workerId/record-file", otherStatuses: NOT_HELD },
  input: Schema.Struct({ runId: Schema.String, attempt: Schema.Finite, ...ArtifactSchema.fields, ...WorkerIdInput.fields }),
  output: Done,
  effects: WRITE,
});

export const pruneFiles = contract({
  id: "workers.pruneFiles",
  summary: "Remove intermediate published artifacts of a run from R2, local storage and artifact records, keeping only `keepUris` and operator attachments.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/:workerId/prune-files", otherStatuses: NOT_HELD },
  input: Schema.Struct({ runId: Schema.String, attempt: Schema.Finite, keepUris: Schema.Array(Schema.String), ...WorkerIdInput.fields }),
  output: Schema.Struct({ ...Done.fields, removed: Schema.Finite, freedBytes: Schema.Finite }),
  effects: WRITE,
});

/** The folders of a machine that makes very many runs: more are asked about in the next call. */
const MOST_FOLDERS = 5000;

export const adviseRunFolders = contract({
  id: "workers.runFolders",
  summary: "Tell a worker which working folders of runs it may remove from its disk, and how much free disk it has to keep.",
  details:
    "`runIds` are the folders it has, and `freeGb` what is free on their disk. `remove` names those whose run has been over for `[storage] run_folder_minutes_after_end`, or has waited for a person for `run_folder_minutes_while_waiting`, and that no worker holds. `toMakeRoom` names the other folders of such runs, the one that rested longest first, while less than `worker_low_free_gb` is free: remove them one by one until there is that much. A folder is in neither list unless every file its run published is where the control plane serves it from, at the size that was recorded. A name that is no run of this control plane is in neither list: remove its folder once nothing has touched it for `idleDays`. With less than `minFreeGb` free, claim no run. People are told once a day when a worker is below one of the two limits. `tidy` holds the `[[tidy_folders]]` of config.toml: the other folders of the machine that the worker tidies by itself, each where its `path` leads there.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/:workerId/run-folders" },
  input: Schema.Struct({
    runIds: Schema.Array(Schema.String).pipe(Schema.check(Schema.isMaxLength(MOST_FOLDERS))),
    freeGb: Schema.Finite,
    ...WorkerIdInput.fields,
  }),
  output: Schema.Struct({
    remove: Schema.Array(Schema.String),
    toMakeRoom: Schema.Array(Schema.String),
    idleDays: Schema.Finite,
    lowFreeGb: Schema.Finite,
    minFreeGb: Schema.Finite,
    /** A control plane from before it had such folders names none. */
    tidy: Schema.optionalKey(Schema.Array(TidyFolderSchema)),
  }),
  effects: WRITE,
});

export const askWait = contract({
  id: "workers.askWait",
  summary: "Start a review, timer, signal or child run of a typed workflow, or read its answer; asking again changes nothing.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/:workerId/ask-wait", otherStatuses: NOT_HELD },
  input: Schema.Struct({ ...AskWaitInputSchema.fields, ...WorkerIdInput.fields }),
  output: AskWaitReplySchema,
  effects: SPENDS,
});

export const leaveRun = contract({
  id: "workers.leaveRun",
  summary: "Let go of a run whose workflow waits, needs another worker, or must retry a step.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/:workerId/leave-run", otherStatuses: NOT_HELD },
  input: Schema.Struct({ ...LeaveRunInputSchema.fields, ...WorkerIdInput.fields }),
  output: LeaveRunReplySchema,
  effects: WRITE,
});

export const finishRun = contract({
  id: "workers.finishRun",
  summary: "End a run with what its typed workflow returned, or failed with.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/:workerId/finish-run", otherStatuses: NOT_HELD_OR_TOO_LARGE },
  input: Schema.Struct({ ...FinishRunInputSchema.fields, ...WorkerIdInput.fields }),
  output: FinishRunReplySchema,
  effects: WRITE,
});

export const contracts = [listWorkers, registerWorker, heartbeatWorker, renewWorkerLease, drainWorker, resumeWorker, deregisterWorker, claimRun, completeStage, openRun, startStep, finishStep, stopStep, recordFile, pruneFiles, adviseRunFolders, askWait, leaveRun, finishRun] as const;
