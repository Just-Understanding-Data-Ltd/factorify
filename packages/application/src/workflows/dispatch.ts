import { Effect, Option, Predicate } from "effect";
import {
  findQueue,
  listQueues,
  queuedRuns,
  queueLimit,
  type QueueRefusal,
  queueRefusal,
  type QueueRules,
  type QueueSettings,
  setQueueStatus,
  spentToday,
  upsertQueue,
  waitsForRetry,
} from "@domains/queues";
import {
  type FactoryEventEnvelope,
  type FactoryRunRow,
  findRun,
  findRunRow,
  heldWorkspaces,
  type LeaseRenewal,
  openAttempt,
  openRunWorkflows,
  pinnedWorkflow,
  putBackLeases,
  releaseRuns,
  renewRunLease,
  type RetryPolicy,
  transitionRun,
  type WorkspaceHold,
} from "@domains/factory-runs";
import { type FactoryStopRow, isHeldBy, letThrough, openStop, stoppedFactories, trialsOfChanges } from "@domains/factories";
import { LEASE_TTL_MAX_SEC } from "@factorify/config/schema";
import { workflowKey } from "@factorify/sdk/protocol";
import { capabilitiesWithRoom, hasCapabilities, markWorkerOffline, putBackHeartbeats, registeredByAnother, removeWorker, staleWorkerIds, type WorkerClaimProfile, workerClaimProfile } from "@domains/hosts";
import { attempt, type ControlPlaneError, decodeStrings, inTransaction, refuse, utcDayStart } from "@factorify/runtime";
import { type ClaimLimits, type QueuedRun, type WorkerLack, workerLack, type WorkerStop, workerStop } from "./claim-rules";
import type { SqliteDb } from "../platform/db/sqlite";

/** A run that was just leased to a worker, and its run_claimed event to announce. */
interface ClaimedRun {
  readonly job: FactoryRunRow;
  readonly event: FactoryEventEnvelope;
}

/** The answer to a claim. */
interface RunClaim {
  readonly claimed: ClaimedRun | undefined;
  /** What the first run in line needs that this worker could take but for the room; absent when there is none. */
  readonly passedOver: ReadonlyArray<string> | undefined;
}

/** Why a queued run is not claimed. With nothing set, no run ahead of it and a worker without a stop or a lack, the next claim takes it. */
export interface ClaimExplanation {
  /** The stop of its factory, when that holds it. */
  readonly stopped: FactoryStopRow | undefined;
  /** It waits until then before its next attempt. */
  readonly retryAt: string | undefined;
  /** `name@version`; a run without one is never claimed. */
  readonly workflow: string | undefined;
  readonly needs: ReadonlyArray<string>;
  /** The daily spend cap, when it is reached. */
  readonly dailyCap: { readonly spentMillicents: number; readonly capMillicents: number } | undefined;
  readonly queue: QueueRefusal | undefined;
  /** The budget of its workspace, when that holds it: the month is spent, or as many of its runs are running as may. */
  readonly workspace: WorkspaceHold | undefined;
  /** What keeps each of the workers from it. */
  readonly workers: ReadonlyArray<{ readonly workerId: string; readonly stop: WorkerStop | undefined; readonly lack: WorkerLack | undefined }>;
  /** How many queued runs those that could take it would take first. */
  readonly ahead: number;
}

/** Queued runs that no worker could take, however idle. */
export interface UnservedRuns {
  readonly workflow: string;
  /** What the workers with that workflow lack; undefined when there are none. */
  readonly missing: ReadonlyArray<string> | undefined;
  readonly runIds: ReadonlyArray<string>;
}

const NOTHING_TO_CLAIM = { claimed: undefined, passedOver: undefined };
/** While a factory is not stopped, whoever has its workflow takes a run that was to try a change for longer than this. */
const TRIED_FOR_MS = 7 * 24 * 3600_000;
/** After every retry that waits. */
const WHENEVER = "9999-12-31T23:59:59.999Z";

const needsOf = (requiredCapabilities: string | null): ReadonlyArray<string> =>
  Option.getOrElse(decodeStrings(requiredCapabilities), () => []);

export const makeDispatch = (db: SqliteDb) => {
  const nowIso = () => new Date().toISOString();

  /** A run with its pass mark, so a reader can tell whether its score passes. */
  const getRun = (id: string) => attempt("get", () => findRun(db.orm, id));

  /** The worker processes that a run is kept from as the trial of a change: of one since any of these stops began, and of the last week. */
  const keptFrom = (stops: ReadonlyMap<string, FactoryStopRow>) => {
    const since = [...stops.values()].reduce((first, { stopped_at: at }) => (at < first ? at : first), new Date(Date.now() - TRIED_FOR_MS).toISOString());
    const trials = trialsOfChanges(db.orm, since);
    return ({ id, root_run_id }: { readonly id: string; readonly root_run_id: string | null }): ReadonlyArray<string> => trials.get(id) ?? trials.get(root_run_id ?? "") ?? [];
  };

  /**
   * The runs in line at `at`, in the order they are claimed, with what each asks of a worker. Those that the stop of their
   * factory holds are in none (INV-DISPATCH-095), nor those that the budget of their workspace holds (INV-DISPATCH-121).
   * With `workflows`, only the runs of those.
   */
  function* inLine(at: string, workflows?: ReadonlyArray<string>): Generator<QueuedRun> {
    const stops = stoppedFactories(db.orm);
    const stopped = [...stops.values()].map((stop) => ({ factoryId: stop.factory_id, butFor: letThrough(stop) }));
    const keptFromOf = keptFrom(stops);
    // Asked for no moment in particular, a run is in line whatever a budget holds meanwhile.
    const held = at === WHENEVER ? [] : [...heldWorkspaces(db.orm, at).keys()];
    for (const run of queuedRuns(db.orm, at, stopped, workflows, held)) {
      yield {
        id: run.id,
        queueId: run.queue_id,
        stage: run.current_stage,
        attempts: run.attempts,
        workflow: workflowKey({ name: run.workflow_name, version: run.workflow_version }),
        needs: needsOf(run.required_capabilities),
        keptFrom: keptFromOf(run),
      };
    }
  }

  /** What stops each queue at `now`, looked up once. */
  const queueRefusals = ({ queueRules: rules, perRunCapMillicents = null, now }: ClaimLimits & { readonly now: Date }) => {
    const known = new Map<string, { readonly refusal: QueueRefusal | undefined }>();
    return (queueId: string): QueueRefusal | undefined => {
      const found = known.get(queueId) ?? {
        refusal: queueRefusal(db.orm, queueId, { dayStartIso: utcDayStart(now), perRunCapMillicents, rules }),
      };
      known.set(queueId, found);
      return found.refusal;
    };
  };

  /** An enforced daily cap that is spent, or may be by the runs under way (INV-DISPATCH-031). Paid calls happen in runs, so nothing starts then. */
  const reachedDailyCap = ({
    dailySpendCapMillicents: capMillicents,
    perRunCapMillicents = null,
    now,
  }: ClaimLimits & { readonly now: Date }): ClaimExplanation["dailyCap"] => {
    if (capMillicents === null) return undefined;
    const spentMillicents = spentToday(db.orm, { dayStartIso: utcDayStart(now), perRunCapMillicents });
    return spentMillicents >= capMillicents ? { spentMillicents, capMillicents } : undefined;
  };

  /**
   * The highest-priority queued run this worker may take now: claimable (no retry backoff left),
   * on a queue that admits one more run (INV-DISPATCH-008), of a workflow the worker registered, and
   * put down for no capability it lacks or has no room for (INV-DISPATCH-006), nor kept from it as a
   * trial of newer code (INV-WF-134). Runs that fail a check are
   * skipped for the next one, and `passedOver` is what the first needs that only lacks the room.
   */
  const nextClaimable = (
    worker: Pick<WorkerClaimProfile, "capabilities" | "workflows" | "instanceId"> & { readonly withRoom: ReadonlyArray<string> },
    limits: ClaimLimits & { readonly now: Date; readonly noRoomFor?: ReadonlyArray<ReadonlyArray<string>> },
  ) => {
    let passedOver: ReadonlyArray<string> | undefined;
    const refusalOf = queueRefusals(limits);
    for (const candidate of inLine(limits.now.toISOString(), worker.workflows)) {
      if (workerLack(worker, candidate) !== undefined || refusalOf(candidate.queueId) !== undefined) continue;
      if (hasCapabilities(worker.withRoom, candidate.needs) && !limits.noRoomFor?.some((together) => hasCapabilities(candidate.needs, together))) return { candidate, passedOver };
      passedOver ??= candidate.needs;
    }
    return { candidate: undefined, passedOver };
  };

  return {
    createOrUpdateQueue: (queue: QueueSettings) => inTransaction(db.orm, (tx) => upsertQueue(tx, queue, nowIso())),

    /** Every queue, with how many of its runs are queued, how many run now and may, and whether that limit adapts. */
    listQueues: (rules: QueueRules) =>
      attempt("all", () => listQueues(db.orm).map((queue) => ({ ...queue, adapting: rules.adaptive, limit: queueLimit(queue, rules) }))),

    getQueue: (id: string) => attempt("get", () => findQueue(db.orm, id)),

    /** False when there is no such queue. */
    setQueueStatus: (id: string, status: "active" | "paused" | "draining") =>
      attempt("run", () => setQueueStatus(db.orm, id, status, nowIso())),

    /** Remove a worker after a graceful shutdown, releasing the runs it still held. Undefined, and nothing changes, when another process has its name. */
    deregisterWorker: (workerId: string, retry: RetryPolicy, now: Date, instanceId?: string) =>
      inTransaction(db.orm, (tx) => {
        if (registeredByAnother(tx, workerId, instanceId)) return undefined;
        const released = releaseRuns(tx, { held: { by: workerId }, kind: "release", actor: `worker:${workerId}`, retry, now });
        removeWorker(tx, workerId);
        return released;
      }),

    /**
     * Mark workers whose last heartbeat is older than `ttlSec` offline and release their runs, then
     * release every other run whose own lease has expired (even when its worker restarted in time).
     * What a clock that was ahead dated counts from now (INV-DISPATCH-110).
     */
    reclaimStaleWorkers: ({ ttlSec, retry, now }: { readonly ttlSec: number; readonly retry: RetryPolicy; readonly now: Date }) =>
      inTransaction(db.orm, (tx) => {
        const at = now.toISOString();
        putBackHeartbeats(tx, at);
        putBackLeases(tx, new Date(now.getTime() + LEASE_TTL_MAX_SEC * 1000).toISOString());
        const reclaim = (held: { readonly by: string } | { readonly expiredAt: string }) =>
          releaseRuns(tx, { held, kind: "reclaim", actor: "system:reaper", retry, now });
        const stale = staleWorkerIds(tx, new Date(now.getTime() - ttlSec * 1000).toISOString());
        const released = stale.map((workerId) => {
          markWorkerOffline(tx, workerId);
          return reclaim({ by: workerId });
        });
        released.push(reclaim({ expiredAt: at }));
        return {
          offlineWorkers: stale,
          reclaimedRuns: released.reduce((sum, r) => sum + r.requeued, 0),
          deadLetteredRuns: released.reduce((sum, r) => sum + r.deadLettered, 0),
          cancelledRuns: released.reduce((sum, r) => sum + r.cancelled, 0),
          events: released.flatMap((r) => r.events),
        };
      }),

    /**
     * Lease the next run this worker may take, or null when there is none. Nothing is leased to a
     * worker that is not online or already holds as many running leases as its registered
     * max_concurrency (INV-DISPATCH-007), nor once an enforced daily spend cap is spent, or may be by
     * the runs under way (INV-DISPATCH-031). The claim
     * goes through the run state machine and opens the attempt's record in the same transaction
     * (INV-DISPATCH-003); `attempts` is the fencing token renew, complete and activity writes name.
     */
    claimNextRun: (
      workerId: string,
      params: ClaimLimits & {
        readonly leaseTtlSec: number;
        readonly available?: ReadonlyArray<string> | undefined;
        readonly noRoomFor?: ReadonlyArray<ReadonlyArray<string>>;
        readonly instanceId?: string | undefined;
        readonly now: Date;
      },
    ): Effect.Effect<RunClaim, ControlPlaneError> =>
      inTransaction(db.orm, (tx) => {
        const worker = registeredByAnother(tx, workerId, params.instanceId) ? undefined : workerClaimProfile(tx, workerId);
        if (worker === undefined || workerStop(worker) !== undefined || reachedDailyCap(params) !== undefined) return NOTHING_TO_CLAIM;
        const at = params.now.toISOString();
        const { candidate, passedOver } = nextClaimable({ ...worker, withRoom: capabilitiesWithRoom(worker.capabilities, params.available) }, params);
        if (!candidate) return { claimed: undefined, passedOver };
        const attempt = candidate.attempts + 1;
        const claimed = transitionRun(tx, {
          runId: candidate.id,
          from: ["queued"],
          to: "running",
          kind: "claim",
          actor: `worker:${workerId}`,
          set: {
            leased_by_worker: workerId,
            lease_expires_at: new Date(params.now.getTime() + params.leaseTtlSec * 1000).toISOString(),
            attempts: attempt,
            not_before: null,
            required_capabilities: null,
          },
          at,
          event: { stageId: candidate.stage, workerId, detail: { leaseTtlSec: params.leaseTtlSec } },
        });
        if (!claimed.ok) return NOTHING_TO_CLAIM;
        openAttempt(tx, { runId: candidate.id, attempt, workerId, stageId: candidate.stage, at });
        const job = findRunRow(tx, candidate.id);
        return { claimed: job && { job, event: claimed.event }, passedOver };
      }),

    /** Why no claim takes this queued run now, by the rules `claimNextRun` follows for these workers. Changes nothing. */
    explainClaim: (
      run: Pick<FactoryRunRow, "id" | "factory_id" | "root_run_id" | "queue_id" | "manifest_json" | "required_capabilities" | "not_before" | "workspace_id">,
      workerIds: ReadonlyArray<string>,
      limits: ClaimLimits & { readonly now: Date },
    ): Effect.Effect<ClaimExplanation, ControlPlaneError> =>
      attempt("explain a claim", () => {
        const at = limits.now.toISOString();
        const pinned = pinnedWorkflow(run.manifest_json);
        const workflow = pinned && workflowKey(pinned);
        const needs = needsOf(run.required_capabilities);
        const stop = openStop(db.orm, run.factory_id);
        const stopped = stop && isHeldBy(stop, run) ? stop : undefined;
        const refusalOf = queueRefusals(limits);
        const queue = refusalOf(run.queue_id);
        const retryAt = run.not_before !== null && waitsForRetry(run.not_before, at) ? run.not_before : undefined;
        const workspace = run.workspace_id === null ? undefined : heldWorkspaces(db.orm, at, run.workspace_id).get(run.workspace_id);
        const kept = keptFrom(stoppedFactories(db.orm))(run);
        const profiles = workerIds.map((workerId) => ({ workerId, profile: workerClaimProfile(db.orm, workerId) }));
        const workers = profiles.map(({ workerId, profile }) => ({
          workerId,
          stop: workerStop(profile),
          lack: profile && workflow !== undefined ? workerLack(profile, { workflow, needs, keptFrom: kept }) : undefined,
        }));
        // The ones that will ask again, and could then take it.
        const takers = profiles.flatMap(({ profile }, index) =>
          profile?.status === "online" && workers[index]?.lack === undefined ? [profile] : [],
        );
        let ahead = 0;
        // A run that the stop of its factory or the budget of its workspace holds, on a queue that is not active, or whose retry is not due, is in no line.
        if (workflow !== undefined && stopped === undefined && workspace === undefined && retryAt === undefined && (queue === undefined || queue.reason === "full" || queue.reason === "spent")) {
          for (const other of inLine(at)) {
            if (other.id === run.id) break;
            const leaves = other.queueId === run.queue_id || refusalOf(other.queueId) === undefined;
            if (leaves && takers.some((taker) => workerLack(taker, other) === undefined)) ahead += 1;
          }
        }
        return { stopped, retryAt, workflow, needs, dailyCap: reachedDailyCap(limits), queue, workspace, workers, ahead };
      }),

    /** What stops all queues, or each of these, by the rules that `claimNextRun` follows. Changes nothing. */
    explainQueues: (
      queueIds: ReadonlyArray<string>,
      limits: ClaimLimits & { readonly now: Date },
    ): Effect.Effect<{ readonly dailyCap: ClaimExplanation["dailyCap"]; readonly refusals: ReadonlyMap<string, QueueRefusal> }, ControlPlaneError> =>
      attempt("explain what stops the queues", () => {
        const refusalOf = queueRefusals(limits);
        const refusals = queueIds.flatMap((id) => {
          const refusal = refusalOf(id);
          return refusal ? [[id, refusal] as const] : [];
        });
        return { dailyCap: reachedDailyCap(limits), refusals: new Map(refusals) };
      }),

    /** The queued runs on active queues that none of these workers could take, however idle, by what is missing. Changes nothing. */
    unservedRuns: (workerIds: ReadonlyArray<string>): Effect.Effect<ReadonlyArray<UnservedRuns>, ControlPlaneError> =>
      attempt("find runs without a worker", () => {
        const workers = workerIds.flatMap((workerId) => workerClaimProfile(db.orm, workerId) ?? []);
        const groups = new Map<string, { readonly workflow: string; readonly missing: ReadonlyArray<string> | undefined; readonly runIds: Array<string> }>();
        for (const run of inLine(WHENEVER)) {
          const lacks = workers.map((worker) => workerLack(worker, run));
          if (lacks.includes(undefined)) continue;
          // Of the workers with its workflow, the one that comes closest says what is missing.
          const [missing] = lacks
            .flatMap((lack) => (lack?.reason === "capabilities" ? [lack.missing] : lack?.reason === "old_code" ? [["the last change of its code"]] : []))
            .sort((a, b) => a.length - b.length);
          const key = JSON.stringify([run.workflow, missing]);
          const group = groups.get(key) ?? { workflow: run.workflow, missing, runIds: [] };
          group.runIds.push(run.id);
          groups.set(key, group);
        }
        return [...groups.values()];
      }),

    /** The runs that are not over, each with the workflow it needs to go on. */
    openRunWorkflows: () => attempt("all", () => openRunWorkflows(db.orm)),

    /**
     * Extend the lease by `leaseTtlSec` (already bounded by clampLeaseTtlSec). Only the holder of
     * the run's current attempt renews, and only before the lease expires: a renewal at or after
     * lease_expires_at is refused even when the reaper has not reclaimed the run yet (INV-DISPATCH-002).
     * The answer names the new expiry (null when refused) and whether the run holds a pending
     * cancel request, so the worker stops the attempt (INV-DISPATCH-005).
     */
    renewLease: (
      workerId: string,
      params: { readonly runId: string; readonly attempt: number; readonly leaseTtlSec: number; readonly now: Date },
    ): Effect.Effect<LeaseRenewal, ControlPlaneError> =>
      inTransaction(db.orm, (tx) => renewRunLease(tx, workerId, params)),

    getRun,

    /** The run, or not_found: every call about one run answers 404 when there is none. */
    requireRun: (id: string) =>
      Effect.filterOrFail(getRun(id), Predicate.isNotUndefined, () => refuse("not_found", `Run "${id}" not found`)),
  };
};

export type Dispatch = ReturnType<typeof makeDispatch>;
