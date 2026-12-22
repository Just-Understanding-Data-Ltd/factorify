import { sql, type SQL } from "drizzle-orm";
import { Effect, Option, Schema } from "effect";
import { queueAdmitsClaim } from "@tx-agent-kit/queues";
import { capabilitiesWithRoom, stageCapabilities, workerCanRunStage } from "@tx-agent-kit/factories";
import {
  attemptsUsed,
  CLEAR_RUN_LEASE,
  closeAttempt,
  finishCancelRequest,
  continuesFromJournal,
  nextNotBefore,
  openAttempt,
  pendingCancelRequest,
  transitionRun,
  type FactoryEventEnvelope,
  type RetryPolicy,
  RUN_PASS_THRESHOLD_SQL,
} from "@tx-agent-kit/factory-runs";
import { workflowKey } from "@tx-agent-kit/sdk/protocol";
import { markWorkerOffline, removeWorker, staleWorkerIds, workerClaimProfile } from "@tx-agent-kit/hosts";
import type { ControlPlaneError } from "../schemas";
import type { SqliteDb } from "./sqlite";

export interface QueueRow {
  readonly id: string;
  readonly kind: string;
  readonly status: string;
  readonly priority_policy: string;
  readonly min_concurrency: number;
  readonly max_concurrency: number;
  readonly cwnd: number;
  readonly ssthresh: number;
  readonly rtt_ewma_ms: number | null;
  readonly consecutive_failures: number;
  readonly last_failure_sig: string | null;
  readonly spend_cap_millicents: number | null;
  readonly updated_at: string;
}

export interface RunRow {
  readonly id: string;
  readonly factory_id: string;
  readonly queue_id: string;
  readonly arm_id: string;
  readonly title: string;
  readonly status: string;
  readonly current_stage: string;
  readonly priority: string;
  readonly input_sha256: string;
  readonly manifest_json: string;
  readonly timeline_ast_json: string | null;
  readonly leased_by_worker: string | null;
  readonly lease_expires_at: string | null;
  readonly rubric_score: number | null;
  readonly blocker_count: number | null;
  readonly human_verdict: string | null;
  readonly final_artifact_uri: string | null;
  readonly final_artifact_sha256: string | null;
  readonly cost_millicents: number;
  readonly attempts: number;
  readonly last_error: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly published_at: string | null;
  readonly parent_run_id: string | null;
  readonly parent_stage_id: string | null;
  readonly root_run_id: string | null;
  readonly depth: number;
  /** JSON list of the capabilities a typed workflow's next step needs; null when it asks for none. */
  readonly required_capabilities: string | null;
  readonly child_count?: number;
}

/** What a lease release did: the runs it requeued, dead-lettered and cancelled, and the events to announce. */
export interface LeaseRelease {
  readonly requeued: number;
  readonly deadLettered: number;
  /** Runs that held a pending cancel request and so ended cancelled (INV-DISPATCH-004). */
  readonly cancelled: number;
  /** Each run's transition and attempt-closed events, committed with the release. */
  readonly events: ReadonlyArray<FactoryEventEnvelope>;
}

/** The answer to a lease renewal (INV-DISPATCH-002, 005). */
export interface LeaseRenewal {
  readonly renewed: boolean;
  /** The lease's new expiry, or null when the renewal was refused. */
  readonly leaseExpiresAt: string | null;
  /** True exactly when the run holds a pending cancel request. */
  readonly cancelRequested: boolean;
}

/** A run that was just leased to a worker, and its run_claimed event to announce. */
export interface ClaimedRun {
  readonly job: RunRow;
  readonly event: FactoryEventEnvelope;
}

const RunningLeases = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    factory_id: Schema.String,
    queue_id: Schema.String,
    current_stage: Schema.String,
    attempts: Schema.Number,
    leased_by_worker: Schema.NullOr(Schema.String),
    manifest_json: Schema.String,
  }),
);

const decodeClaimCandidate = Schema.decodeUnknownSync(
  Schema.Struct({
    id: Schema.String,
    queue_id: Schema.String,
    current_stage: Schema.String,
    attempts: Schema.Number,
    stages_json: Schema.NullOr(Schema.String),
    planned: Schema.Number,
    workflow_name: Schema.NullOr(Schema.String),
    workflow_version: Schema.NullOr(Schema.Number),
    required_capabilities: Schema.NullOr(Schema.String),
  }),
);

const decodeNeeds = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)));

const SpendTotal = Schema.Array(Schema.Struct({ total: Schema.NullOr(Schema.Number) }));

const utcDayStart = (at: string): string => `${at.slice(0, 10)}T00:00:00.000Z`;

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
      db.orm.all(sql`SELECT id, factory_id, queue_id, current_stage, attempts, leased_by_worker, manifest_json
        FROM factory_runs WHERE status = 'running' AND (${where})`),
    );
    const counts = { requeued: 0, dead_lettered: 0, cancelled: 0 };
    const events: Array<FactoryEventEnvelope> = [];
    for (const run of running) {
      const workerId = run.leased_by_worker ?? "unknown";
      const cancelRequest = pendingCancelRequest(db.orm, run.id);
      const used = attemptsUsed(db.orm, { id: run.id, attempts: run.attempts, planned: continuesFromJournal(run.manifest_json) });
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
   * The highest-priority queued run this worker may take now: claimable (no retry backoff left),
   * on a queue that admits one more run (INV-DISPATCH-008), at a stage whose declared capabilities
   * the worker registered (INV-DISPATCH-006), as the run was created with. A run of a typed workflow
   * instead needs a worker that registered that workflow and has the capabilities its next step was
   * put down for. Runs that fail a check are skipped for the next one.
   */
  const nextClaimable = (capabilities: ReadonlyArray<string>, workflows: ReadonlyArray<string>, plannedOnly: boolean, at: string) => {
    const dayStart = utcDayStart(at);
    const admitted = new Map<string, boolean>();
    const queueAdmits = (queueId: string): boolean => {
      const known = admitted.get(queueId);
      if (known !== undefined) return known;
      const admits = queueAdmitsClaim(db.orm, queueId, dayStart);
      admitted.set(queueId, admits);
      return admits;
    };
    const queued = db.raw
      .prepare(
        `SELECT r.id, r.queue_id, r.current_stage, r.attempts,
           COALESCE(json_extract(r.manifest_json, '$.stagePlan'), f.stages_json) AS stages_json,
           json_type(r.manifest_json, '$.stagePlan') IS NOT NULL AS planned,
           json_extract(r.manifest_json, '$.workflow.name') AS workflow_name,
           json_extract(r.manifest_json, '$.workflow.version') AS workflow_version,
           r.required_capabilities
         FROM factory_runs r
         JOIN queues q ON q.id = r.queue_id
         LEFT JOIN factories f ON f.id = r.factory_id
         WHERE r.status = 'queued' AND q.status = 'active' AND (r.not_before IS NULL OR r.not_before <= ?)
         ORDER BY
           CASE r.priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END,
           r.created_at ASC`,
      )
      .iterate(at);
    for (const row of queued) {
      const candidate = decodeClaimCandidate(row);
      const { workflow_name: name, workflow_version: version } = candidate;
      const workflow = name !== null && version !== null ? workflowKey({ name, version }) : undefined;
      if (workflow === undefined ? plannedOnly && candidate.planned === 0 : !workflows.includes(workflow)) continue;
      const required =
        workflow === undefined
          ? stageCapabilities(candidate.stages_json ?? "[]", candidate.current_stage)
          : Option.getOrElse(decodeNeeds(candidate.required_capabilities), () => []);
      if (queueAdmits(candidate.queue_id) && workerCanRunStage(capabilities, required)) return candidate;
    }
    return undefined;
  };

  return {
    ensureQueue: (
      id: string,
      kind: "intake" | "resource" = "intake",
      maxConc = 3,
      priorityPolicy: "fifo" | "priority" | "deadline" = "priority",
      spendCapMillicents: number | null = null,
    ) =>
      db.run(
        `INSERT INTO queues (id, kind, status, priority_policy, min_concurrency, max_concurrency, cwnd, ssthresh, spend_cap_millicents, updated_at)
         VALUES (?, ?, 'active', ?, 1, ?, 1, ?, ?, ?)
         ON CONFLICT(id) DO NOTHING`,
        [id, kind, priorityPolicy, maxConc, maxConc, spendCapMillicents, nowIso()],
      ),

    createOrUpdateQueue: (params: {
      readonly id: string;
      readonly kind: "intake" | "resource";
      readonly maxConcurrency: number;
      readonly priorityPolicy: "fifo" | "priority" | "deadline";
      readonly spendCapMillicents: number | null;
    }) =>
      db.withImmediateTx(() => {
        const ts = nowIso();
        const maxC = Math.max(1, Math.min(64, Math.floor(params.maxConcurrency)));
        db.raw
          .prepare(
            `INSERT INTO queues (id, kind, status, priority_policy, min_concurrency, max_concurrency, cwnd, ssthresh, spend_cap_millicents, updated_at)
             VALUES (?, ?, 'active', ?, 1, ?, 1, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               kind = excluded.kind,
               priority_policy = excluded.priority_policy,
               max_concurrency = excluded.max_concurrency,
               spend_cap_millicents = excluded.spend_cap_millicents,
               updated_at = excluded.updated_at`,
          )
          .run(params.id, params.kind, params.priorityPolicy, maxC, maxC, params.spendCapMillicents, ts);
        return db.raw.prepare(`SELECT * FROM queues WHERE id = ?`).get(params.id) as object as QueueRow;
      }),

    listQueues: () => db.all<QueueRow>(`SELECT * FROM queues ORDER BY kind, id`),

    getQueue: (id: string) => db.get<QueueRow>(`SELECT * FROM queues WHERE id = ?`, [id]),

    setQueueStatus: (id: string, status: "active" | "paused" | "draining") =>
      db.run(`UPDATE queues SET status = ?, updated_at = ? WHERE id = ?`, [status, nowIso(), id]),

    scaleQueue: (id: string, minConc: number, maxConc: number) =>
      db.run(
        `UPDATE queues SET min_concurrency = ?, max_concurrency = ?, cwnd = MIN(MAX(cwnd, ?), ?), updated_at = ? WHERE id = ?`,
        [minConc, maxConc, minConc, maxConc, nowIso(), id],
      ),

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
     * max_concurrency (INV-DISPATCH-007), nor once an enforced daily spend cap is spent. The claim
     * goes through the run state machine and opens the attempt's record in the same transaction
     * (INV-DISPATCH-003); `attempts` is the fencing token renew, complete and activity writes name.
     */
    claimNextRun: (
      workerId: string,
      params: { readonly leaseTtlSec: number; readonly dailySpendCapMillicents: number | null; readonly plannedOnly?: boolean; readonly available?: ReadonlyArray<string> | undefined; readonly now: Date },
    ): Effect.Effect<ClaimedRun | null, ControlPlaneError> =>
      db
        .withImmediateTx(() => {
          const worker = workerClaimProfile(db.orm, workerId);
          if (worker?.status !== "online" || worker.runningLeases >= worker.maxConcurrency) return null;
          const at = params.now.toISOString();

          // An enforced daily cap that is already spent starts no new work (paid calls happen in runs).
          if (params.dailySpendCapMillicents !== null) {
            const [spent] = Schema.decodeUnknownSync(SpendTotal)(
              db.orm.all(sql`SELECT SUM(millicents) AS total FROM spend_entries
                WHERE cost_kind = 'billed' AND created_at >= ${utcDayStart(at)}`),
            );
            if ((spent?.total ?? 0) >= params.dailySpendCapMillicents) return null;
          }

          const candidate = nextClaimable(capabilitiesWithRoom(worker.capabilities, params.available), worker.workflows, params.plannedOnly === true, at);
          if (!candidate) return null;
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
            event: { stageId: candidate.current_stage, workerId, detail: { leaseTtlSec: params.leaseTtlSec } },
          });
          if (!claimed.ok) return null;
          openAttempt(db.orm, { runId: candidate.id, attempt, workerId, stageId: candidate.current_stage, at });
          return { runId: candidate.id, event: claimed.event };
        })
        .pipe(
          Effect.flatMap((claimed) =>
            claimed
              ? db
                  .get<RunRow>(`SELECT * FROM factory_runs WHERE id = ?`, [claimed.runId])
                  .pipe(Effect.map((job) => (job ? { job, event: claimed.event } : null)))
              : Effect.succeed(null),
          ),
        ),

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

    listRuns: (filters?: {
      readonly factoryId?: string;
      readonly status?: string;
      readonly unannotatedOnly?: boolean;
      readonly limit?: number;
    }) => {
      const clauses: Array<string> = [];
      const params: Array<string | number> = [];
      if (filters?.factoryId) {
        clauses.push("factory_id = ?");
        params.push(filters.factoryId);
      }
      if (filters?.status) {
        clauses.push("status = ?");
        params.push(filters.status);
      }
      if (filters?.unannotatedOnly) {
        clauses.push("human_verdict IS NULL");
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const limit = filters?.limit ?? 200;
      params.push(limit);
      return db.all<RunRow>(
        `SELECT * FROM factory_runs ${where} ORDER BY created_at DESC LIMIT ?`,
        params,
      );
    },

    /** A run with its factory's pass mark, so a reader can tell whether its score passes. */
    getRun: (id: string) =>
      db.get<RunRow & { readonly pass_threshold: number }>(
        `SELECT *, ${RUN_PASS_THRESHOLD_SQL} AS pass_threshold FROM factory_runs WHERE id = ?`,
        [id],
      ),

    hasInputHash: (factoryId: string, inputSha256: string) =>
      db
        .get<{ readonly id: string }>(
          `SELECT id FROM factory_runs WHERE factory_id = ? AND input_sha256 = ? LIMIT 1`,
          [factoryId, inputSha256],
        )
        .pipe(Effect.map((row) => row !== undefined)),
  };
};

export type ExecutionRepo = ReturnType<typeof makeExecutionRepo>;
