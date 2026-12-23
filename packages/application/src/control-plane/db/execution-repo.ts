import { sql, type SQL } from "drizzle-orm";
import { Effect, Option, Schema } from "effect";
import { queueLimit, type QueueRefusal, queueRefusal, type QueueRules } from "@domains/queues";
import {
  attemptsUsed,
  CLEAR_RUN_LEASE,
  closeAttempt,
  finishCancelRequest,
  nextNotBefore,
  openAttempt,
  pendingCancelRequest,
  transitionRun,
  type FactoryEventEnvelope,
  type RetryPolicy,
  pinnedWorkflow,
  RUN_PASS_THRESHOLD_SQL,
} from "@domains/factory-runs";
import { workflowKey } from "@factorify/sdk/protocol";
import { capabilitiesWithRoom, hasCapabilities, markWorkerOffline, removeWorker, staleWorkerIds, workerClaimProfile } from "@domains/hosts";
import { decodeStrings, sqliteAttempt } from "@factorify/runtime";
import { type ClaimLimits, type QueuedRun, type WorkerLack, workerLack, type WorkerStop, workerStop } from "../claim-rules";
import { ControlPlaneError } from "../schemas";
import { QueueRow, RunRow } from "./rows";
import type { SqliteDb } from "./sqlite";

const QueueWithRuns = Schema.Struct({ ...QueueRow.fields, running: Schema.Number, queued: Schema.Number });
const RunWithPassMark = Schema.Struct({ ...RunRow.fields, pass_threshold: Schema.Number });

/** What a lease release did: the runs it requeued, dead-lettered and cancelled, and the events to announce. */
interface LeaseRelease {
  readonly requeued: number;
  readonly deadLettered: number;
  /** Runs that held a pending cancel request and so ended cancelled (INV-DISPATCH-004). */
  readonly cancelled: number;
  /** Each run's transition and attempt-closed events, committed with the release. */
  readonly events: ReadonlyArray<FactoryEventEnvelope>;
}

/** The answer to a lease renewal (INV-DISPATCH-002, 005). */
interface LeaseRenewal {
  readonly renewed: boolean;
  /** The lease's new expiry, or null when the renewal was refused. */
  readonly leaseExpiresAt: string | null;
  /** True exactly when the run holds a pending cancel request. */
  readonly cancelRequested: boolean;
}

/** A run that was just leased to a worker, and its run_claimed event to announce. */
interface ClaimedRun {
  readonly job: RunRow;
  readonly event: FactoryEventEnvelope;
}

/** The answer to a claim. */
export interface RunClaim {
  readonly claimed: ClaimedRun | undefined;
  /** What the first run in line needs that this worker could take but for the room; absent when there is none. */
  readonly passedOver: ReadonlyArray<string> | undefined;
}

/** Why a queued run is not claimed. With nothing set, no run ahead of it and a worker without a stop or a lack, the next claim takes it. */
export interface ClaimExplanation {
  /** It waits until then before its next attempt. */
  readonly retryAt: string | undefined;
  /** `name@version`; a run without one is never claimed. */
  readonly workflow: string | undefined;
  readonly needs: ReadonlyArray<string>;
  /** The daily spend cap, when it is reached. */
  readonly dailyCap: { readonly spentMillicents: number; readonly capMillicents: number } | undefined;
  readonly queue: QueueRefusal | undefined;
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

const NOTHING_TO_CLAIM = { leased: undefined, passedOver: undefined };
/** After every retry that waits. */
const WHENEVER = "9999-12-31T23:59:59.999Z";

const RunningLeases = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    factory_id: Schema.String,
    queue_id: Schema.String,
    current_stage: Schema.String,
    attempts: Schema.Number,
    leased_by_worker: Schema.NullOr(Schema.String),
  }),
);

const decodeClaimCandidate = Schema.decodeUnknownSync(
  Schema.Struct({
    id: Schema.String,
    queue_id: Schema.String,
    current_stage: Schema.String,
    attempts: Schema.Number,
    workflow_name: Schema.String,
    workflow_version: Schema.Number,
    required_capabilities: Schema.NullOr(Schema.String),
  }),
);

const SpendTotal = Schema.Array(Schema.Struct({ total: Schema.NullOr(Schema.Number) }));

const utcDayStart = (at: string): string => `${at.slice(0, 10)}T00:00:00.000Z`;

const needsOf = (requiredCapabilities: string | null): ReadonlyArray<string> =>
  Option.getOrElse(decodeStrings(requiredCapabilities), () => []);

const attempt = sqliteAttempt((failure) => new ControlPlaneError(failure));

export const makeExecutionRepo = (db: SqliteDb) => {
  const nowIso = () => new Date().toISOString();

  /**
   * Take running runs off their worker (deregister, offline worker or expired lease), each through
   * the run state machine. A run holding a pending cancel request ends cancelled with reason
   * cancel_requested and its scope closed (INV-DISPATCH-004); otherwise a run at the retry policy's
   * attempt limit is dead-lettered with max_attempts_exceeded, and every other one goes back on its
   * queue, claimable again after the retry backoff (not_before). Each released attempt is closed
   * with its outcome and its own event.
   */
  const releaseRuns = (
    where: SQL,
    kind: "release" | "reclaim",
    actor: string,
    retry: RetryPolicy,
    now: Date,
  ): LeaseRelease => {
    const at = now.toISOString();
    const running = Schema.decodeUnknownSync(RunningLeases)(
      db.orm.all(sql`SELECT id, factory_id, queue_id, current_stage, attempts, leased_by_worker
        FROM factory_runs WHERE status = 'running' AND (${where})`),
    );
    const counts = { requeued: 0, dead_lettered: 0, cancelled: 0 };
    const events: Array<FactoryEventEnvelope> = [];
    for (const run of running) {
      const workerId = run.leased_by_worker ?? "unknown";
      const cancelRequest = pendingCancelRequest(db.orm, run.id);
      const used = attemptsUsed(db.orm, run.id);
      const outcome =
        cancelRequest !== undefined ? "cancelled" : used >= retry.maxAttempts ? "dead_lettered" : "requeued";
      const result = transitionRun(db.orm, {
        runId: run.id,
        from: ["running"],
        actor,
        at,
        event: {
          stageId: run.current_stage,
          workerId,
          ...(cancelRequest !== undefined
            ? { detail: { requestedBy: cancelRequest.sender, requestReason: cancelRequest.note } }
            : {}),
        },
        ...(outcome === "cancelled"
          ? { to: "cancelled", kind, reason: "cancel_requested", set: CLEAR_RUN_LEASE }
          : outcome === "dead_lettered"
            ? { to: "failed", kind: "dead_letter", set: { ...CLEAR_RUN_LEASE, last_error: "max_attempts_exceeded" } }
            : { to: "queued", kind, set: { ...CLEAR_RUN_LEASE, not_before: nextNotBefore(used, retry, now) } }),
      });
      if (!result.ok) continue;
      counts[outcome] += 1;
      events.push(
        ...result.relatedEvents,
        result.event,
        // Closed before the cancelled run's scope, which would otherwise cancel the record without its outcome.
        closeAttempt(db.orm, {
          runId: run.id,
          factoryId: run.factory_id,
          queueId: run.queue_id,
          stageId: run.current_stage,
          attempt: run.attempts,
          workerId,
          outcome,
          actor,
          at,
        }),
      );
      if (outcome === "cancelled") finishCancelRequest(db.orm, run.id, at);
    }
    return { requeued: counts.requeued, deadLettered: counts.dead_lettered, cancelled: counts.cancelled, events };
  };

  /**
   * The runs that may be claimed at `at` on the queues that are active, in the order they are claimed. A run
   * without a workflow is never claimed.
   */
  function* queuedRuns(at: string): Generator<QueuedRun> {
    const queued = db.raw
      .prepare(
        `SELECT r.id, r.queue_id, r.current_stage, r.attempts,
           json_extract(r.manifest_json, '$.workflow.name') AS workflow_name,
           json_extract(r.manifest_json, '$.workflow.version') AS workflow_version,
           r.required_capabilities
         FROM factory_runs r
         JOIN queues q ON q.id = r.queue_id
         WHERE r.status = 'queued' AND q.status = 'active' AND (r.not_before IS NULL OR r.not_before <= ?)
           AND workflow_name IS NOT NULL AND workflow_version IS NOT NULL
         ORDER BY
           CASE r.priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END,
           r.created_at ASC`,
      )
      .iterate(at);
    for (const row of queued) {
      const { id, queue_id, current_stage, attempts, workflow_name, workflow_version, required_capabilities } = decodeClaimCandidate(row);
      yield {
        id,
        queueId: queue_id,
        stage: current_stage,
        attempts,
        workflow: workflowKey({ name: workflow_name, version: workflow_version }),
        needs: needsOf(required_capabilities),
      };
    }
  }

  /** What stops each queue at `now`, looked up once. */
  const queueRefusals = ({ queueRules: rules, perRunCapMillicents = null, now }: ClaimLimits & { readonly now: Date }) => {
    const known = new Map<string, { readonly refusal: QueueRefusal | undefined }>();
    return (queueId: string): QueueRefusal | undefined => {
      const found = known.get(queueId) ?? {
        refusal: queueRefusal(db.orm, queueId, { dayStartIso: utcDayStart(now.toISOString()), perRunCapMillicents, rules }),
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
    const [spent] = Schema.decodeUnknownSync(SpendTotal)(
      db.orm.all(sql`SELECT (SELECT COALESCE(SUM(millicents), 0) FROM spend_entries
          WHERE cost_kind = 'billed' AND created_at >= ${utcDayStart(now.toISOString())})
        + (SELECT COALESCE(SUM(MAX(0, ${perRunCapMillicents} - cost_millicents)), 0) FROM factory_runs
          WHERE status = 'running') AS total`),
    );
    const spentMillicents = spent?.total ?? 0;
    return spentMillicents >= capMillicents ? { spentMillicents, capMillicents } : undefined;
  };

  /**
   * The highest-priority queued run this worker may take now: claimable (no retry backoff left),
   * on a queue that admits one more run (INV-DISPATCH-008), of a workflow the worker registered, and
   * put down for no capability it lacks or has no room for (INV-DISPATCH-006). Runs that fail a check are
   * skipped for the next one, and `passedOver` is what the first needs that only lacks the room.
   */
  const nextClaimable = (
    worker: { readonly capabilities: ReadonlyArray<string>; readonly workflows: ReadonlyArray<string>; readonly withRoom: ReadonlyArray<string> },
    limits: ClaimLimits & { readonly now: Date; readonly noRoomFor?: ReadonlyArray<ReadonlyArray<string>> },
  ) => {
    let passedOver: ReadonlyArray<string> | undefined;
    const refusalOf = queueRefusals(limits);
    for (const candidate of queuedRuns(limits.now.toISOString())) {
      if (workerLack(worker, candidate) !== undefined || refusalOf(candidate.queueId) !== undefined) continue;
      if (hasCapabilities(worker.withRoom, candidate.needs) && !limits.noRoomFor?.some((together) => hasCapabilities(candidate.needs, together))) return { candidate, passedOver };
      passedOver ??= candidate.needs;
    }
    return { candidate: undefined, passedOver };
  };

  return {
    /** Create an intake queue, unless it already exists. */
    ensureQueue: (id: string, maxConcurrency: number) =>
      db.run(
        `INSERT INTO queues (id, kind, status, min_concurrency, max_concurrency, cwnd, ssthresh, updated_at)
         VALUES (?, 'intake', 'active', 1, ?, 1, ?, ?)
         ON CONFLICT(id) DO NOTHING`,
        [id, maxConcurrency, maxConcurrency, nowIso()],
      ),

    createOrUpdateQueue: (params: {
      readonly id: string;
      readonly kind: "intake" | "resource";
      readonly maxConcurrency: number;
      readonly spendCapMillicents: number | null;
    }) =>
      db.withImmediateTx(() => {
        db.raw
          .prepare(
            `INSERT INTO queues (id, kind, status, min_concurrency, max_concurrency, cwnd, ssthresh, spend_cap_millicents, updated_at)
             VALUES (?, ?, 'active', 1, ?, 1, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               kind = excluded.kind,
               max_concurrency = excluded.max_concurrency,
               spend_cap_millicents = excluded.spend_cap_millicents,
               updated_at = excluded.updated_at`,
          )
          .run(params.id, params.kind, params.maxConcurrency, params.maxConcurrency, params.spendCapMillicents, nowIso());
        return Schema.decodeUnknownSync(QueueRow)(db.raw.prepare(`SELECT * FROM queues WHERE id = ?`).get(params.id));
      }),

    /** Every queue, with how many of its runs are queued, how many run now and may, and whether that limit adapts. */
    listQueues: (rules: QueueRules) =>
      db
        .all(
          QueueWithRuns,
          `SELECT q.*, (SELECT COUNT(*) FROM factory_runs r WHERE r.queue_id = q.id AND r.status = 'running') AS running,
             (SELECT COUNT(*) FROM factory_runs r WHERE r.queue_id = q.id AND r.status = 'queued') AS queued
           FROM queues q ORDER BY q.kind, q.id`,
        )
        .pipe(Effect.map((queues) => queues.map((queue) => ({ ...queue, adapting: rules.adaptive, limit: queueLimit(queue, rules) })))),

    getQueue: (id: string) => db.get(QueueRow, `SELECT * FROM queues WHERE id = ?`, [id]),

    setQueueStatus: (id: string, status: "active" | "paused" | "draining") =>
      db.run(`UPDATE queues SET status = ?, updated_at = ? WHERE id = ?`, [status, nowIso(), id]),

    /** Remove a worker after a graceful shutdown, releasing the runs it still held. */
    deregisterWorker: (workerId: string, retry: RetryPolicy, now: Date) =>
      db.withImmediateTx(() => {
        const released = releaseRuns(sql`leased_by_worker = ${workerId}`, "release", `worker:${workerId}`, retry, now);
        removeWorker(db.orm, workerId);
        return released;
      }),

    /**
     * Mark workers whose last heartbeat is older than `ttlSec` offline and release their runs, then
     * release every other run whose own lease has expired (even when its worker restarted in time).
     */
    reclaimStaleWorkers: (params: { readonly ttlSec: number; readonly retry: RetryPolicy; readonly now: Date }) =>
      db.withImmediateTx(() => {
        const at = params.now.toISOString();
        const stale = staleWorkerIds(db.orm, new Date(params.now.getTime() - params.ttlSec * 1000).toISOString());
        const released: Array<LeaseRelease> = [];
        for (const workerId of stale) {
          markWorkerOffline(db.orm, workerId);
          released.push(releaseRuns(sql`leased_by_worker = ${workerId}`, "reclaim", "system:reaper", params.retry, params.now));
        }
        released.push(
          releaseRuns(
            sql`lease_expires_at IS NOT NULL AND lease_expires_at <= ${at}`,
            "reclaim",
            "system:reaper",
            params.retry,
            params.now,
          ),
        );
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
        readonly now: Date;
      },
    ): Effect.Effect<RunClaim, ControlPlaneError> =>
      db
        .withImmediateTx(() => {
          const worker = workerClaimProfile(db.orm, workerId);
          if (worker === undefined || workerStop(worker) !== undefined || reachedDailyCap(params) !== undefined) return NOTHING_TO_CLAIM;
          const at = params.now.toISOString();
          const { candidate, passedOver } = nextClaimable({ ...worker, withRoom: capabilitiesWithRoom(worker.capabilities, params.available) }, params);
          if (!candidate) return { leased: undefined, passedOver };
          const attempt = candidate.attempts + 1;
          const claimed = transitionRun(db.orm, {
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
          openAttempt(db.orm, { runId: candidate.id, attempt, workerId, stageId: candidate.stage, at });
          return { leased: { runId: candidate.id, event: claimed.event }, passedOver };
        })
        .pipe(
          Effect.flatMap(({ leased, passedOver }) =>
            leased
              ? db
                  .get(RunRow, `SELECT * FROM factory_runs WHERE id = ?`, [leased.runId])
                  .pipe(Effect.map((job) => ({ claimed: job && { job, event: leased.event }, passedOver })))
              : Effect.succeed({ claimed: undefined, passedOver }),
          ),
        ),

    /** Why no claim takes this queued run now, by the rules `claimNextRun` follows for these workers. Changes nothing. */
    explainClaim: (
      run: Pick<RunRow, "id" | "queue_id" | "manifest_json" | "required_capabilities" | "not_before">,
      workerIds: ReadonlyArray<string>,
      limits: ClaimLimits & { readonly now: Date },
    ): Effect.Effect<ClaimExplanation, ControlPlaneError> =>
      attempt("explain a claim", () => {
        const at = limits.now.toISOString();
        const pinned = pinnedWorkflow(run.manifest_json);
        const workflow = pinned && workflowKey(pinned);
        const needs = needsOf(run.required_capabilities);
        const refusalOf = queueRefusals(limits);
        const queue = refusalOf(run.queue_id);
        const retryAt = run.not_before !== null && run.not_before > at ? run.not_before : undefined;
        const profiles = workerIds.map((workerId) => ({ workerId, profile: workerClaimProfile(db.orm, workerId) }));
        const workers = profiles.map(({ workerId, profile }) => ({
          workerId,
          stop: workerStop(profile),
          lack: profile && workflow !== undefined ? workerLack(profile, { workflow, needs }) : undefined,
        }));
        // The ones that will ask again, and could then take it.
        const takers = profiles.flatMap(({ profile }, index) =>
          profile?.status === "online" && workers[index]?.lack === undefined ? [profile] : [],
        );
        let ahead = 0;
        // A run on a queue that is not active, or whose retry is not due, is in no line.
        if (workflow !== undefined && retryAt === undefined && (queue === undefined || queue.reason === "full" || queue.reason === "spent")) {
          for (const other of queuedRuns(at)) {
            if (other.id === run.id) break;
            const leaves = other.queueId === run.queue_id || refusalOf(other.queueId) === undefined;
            if (leaves && takers.some((taker) => workerLack(taker, other) === undefined)) ahead += 1;
          }
        }
        return { retryAt, workflow, needs, dailyCap: reachedDailyCap(limits), queue, workers, ahead };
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
        for (const run of queuedRuns(WHENEVER)) {
          const lacks = workers.map((worker) => workerLack(worker, run));
          if (lacks.includes(undefined)) continue;
          // Of the workers with its workflow, the one that comes closest says what is missing.
          const [missing] = lacks
            .flatMap((lack) => (lack?.reason === "capabilities" ? [lack.missing] : []))
            .sort((a, b) => a.length - b.length);
          const key = JSON.stringify([run.workflow, missing]);
          const group = groups.get(key) ?? { workflow: run.workflow, missing, runIds: [] };
          group.runIds.push(run.id);
          groups.set(key, group);
        }
        return [...groups.values()];
      }),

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
      db.withImmediateTx(() => {
        const at = params.now.toISOString();
        const expires = new Date(params.now.getTime() + params.leaseTtlSec * 1000).toISOString();
        const renewed =
          db.raw
            .prepare(
              `UPDATE factory_runs
               SET lease_expires_at = ?, updated_at = ?
               WHERE id = ? AND leased_by_worker = ? AND status = 'running' AND attempts = ? AND lease_expires_at > ?`,
            )
            .run(expires, at, params.runId, workerId, params.attempt, at).changes > 0;
        return {
          renewed,
          leaseExpiresAt: renewed ? expires : null,
          cancelRequested: pendingCancelRequest(db.orm, params.runId) !== undefined,
        };
      }),

    /** A run with its factory's pass mark, so a reader can tell whether its score passes. */
    getRun: (id: string) =>
      db.get(
        RunWithPassMark,
        `SELECT *, ${RUN_PASS_THRESHOLD_SQL} AS pass_threshold FROM factory_runs WHERE id = ?`,
        [id],
      ),
  };
};

export type ExecutionRepo = ReturnType<typeof makeExecutionRepo>;
