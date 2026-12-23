/**
 * The worker registry on the control-plane SQLite database: registration, heartbeats with a
 * short rolling history, draining and removal. Claiming and lease reclaim run inside the caller's
 * transaction on factory_runs and use the free functions here for the worker side.
 */
import { and, asc, desc, eq, inArray, isNull, lt, ne, notInArray, or, sql } from "drizzle-orm";
import { Data, Effect, Option, Schema } from "effect";
import { countOf, decodeStrings, newId, sqliteAttempt, type ControlPlaneSqlite } from "@factorify/runtime";
import { workerHeartbeats, workers } from "./schema";
import { type WorkerLoad, WorkerLoadSchema } from "./worker-load";

type WorkerRow = typeof workers.$inferSelect;
/** A worker as it is listed: its row, with its load read. */
export type Worker = Omit<WorkerRow, "load_json"> & { readonly load: WorkerLoad | null };
export type WorkerHeartbeat = typeof workerHeartbeats.$inferSelect;
export type WorkerStatus = WorkerRow["status"];

export interface WorkerRegistration {
  readonly workerId: string;
  readonly hostSlug: string;
  readonly name: string;
  readonly capabilities: ReadonlyArray<string>;
  readonly maxConcurrency?: number | undefined;
  readonly version?: string | undefined;
  /** The typed workflows it can carry out, each `name@version`. */
  readonly workflows?: ReadonlyArray<string> | undefined;
  /** It was already running, and only changed what it offers. */
  readonly refresh?: boolean | undefined;
  /** The process that registers. Another one keeps the name while it was heard since `heardSince`. */
  readonly instance?: { readonly id: string; readonly heardSince: string } | undefined;
}

/** What a worker reports on each heartbeat; an omitted measurement keeps the last one reported. */
export interface WorkerBeat {
  readonly inFlight: number;
  readonly cwnd?: number | undefined;
  readonly ramFreeGb?: number | undefined;
  readonly swapUsedMb?: number | undefined;
  readonly diskFreeGb?: number | undefined;
  /** Its queues, processor and GPU. */
  readonly load?: WorkerLoad | undefined;
}

export class WorkerRegistryError extends Data.TaggedError("WorkerRegistryError")<{
  readonly code: "conflict" | "db_error";
  readonly message: string;
}> {}

/** Heartbeat samples kept per worker; older ones are pruned as new ones arrive. */
const HEARTBEAT_SAMPLES_KEPT = 120;
/** Samples across all workers that the dashboard charts. */
const HEARTBEAT_HISTORY_LIMIT = 60;

const decodeLoad = Schema.decodeUnknownOption(Schema.fromJsonString(WorkerLoadSchema));

const attempt = sqliteAttempt((failure) => new WorkerRegistryError(failure));

/** What claim checks about a worker: its registration and how many leases it already holds. */
export interface WorkerClaimProfile {
  readonly status: WorkerStatus;
  /** The capabilities it registered: the only ones claim trusts. */
  readonly capabilities: ReadonlyArray<string>;
  /** The typed workflows it registered, each `name@version`. */
  readonly workflows: ReadonlyArray<string>;
  readonly maxConcurrency: number;
  /** Runs it holds a lease on that are still running. */
  readonly runningLeases: number;
}


/**
 * The worker's claim profile, or undefined when it is not registered. factory_runs has no Drizzle
 * definition yet, so its running leases are counted with parameterised SQL. Joins the caller's
 * transaction.
 */
export const workerClaimProfile = (db: ControlPlaneSqlite, workerId: string): WorkerClaimProfile | undefined => {
  const worker = db
    .select({
      status: workers.status,
      capabilities_json: workers.capabilities_json,
      workflows_json: workers.workflows_json,
      max_concurrency: workers.max_concurrency,
    })
    .from(workers)
    .where(eq(workers.worker_id, workerId))
    .get();
  if (!worker) return undefined;
  return {
    status: worker.status,
    capabilities: Option.getOrElse(decodeStrings(worker.capabilities_json), () => []),
    workflows: Option.getOrElse(decodeStrings(worker.workflows_json), () => []),
    maxConcurrency: worker.max_concurrency,
    runningLeases: countOf(db, sql`SELECT COUNT(*) AS n FROM factory_runs WHERE leased_by_worker = ${workerId} AND status = 'running'`),
  };
};

/** Whether an online worker lists this workflow, as `name@version`, and this capability. */
export const someWorkerOffers = (db: ControlPlaneSqlite, { workflow, capability }: { readonly workflow: string; readonly capability: string }): boolean =>
  db
    .select({ capabilities: workers.capabilities_json, workflows: workers.workflows_json })
    .from(workers)
    .where(eq(workers.status, "online"))
    .all()
    .some(
      (worker) =>
        Option.exists(decodeStrings(worker.capabilities), (names) => names.includes(capability)) &&
        Option.exists(decodeStrings(worker.workflows), (names) => names.includes(workflow)),
    );

/**
 * The workers that still count as live (online or draining) but last beat before `cutoff`.
 * Joins the caller's transaction.
 */
export const staleWorkerIds = (db: ControlPlaneSqlite, cutoff: string): ReadonlyArray<string> =>
  db
    .select({ worker_id: workers.worker_id })
    .from(workers)
    .where(and(inArray(workers.status, ["online", "draining"]), lt(workers.last_heartbeat_at, cutoff)))
    .all()
    .map((row) => row.worker_id);

/** Mark a worker offline. Joins the caller's transaction. */
export const markWorkerOffline = (db: ControlPlaneSqlite, workerId: string): void => {
  db.update(workers).set({ status: "offline" }).where(eq(workers.worker_id, workerId)).run();
};

/** Delete a worker and its heartbeat history. Joins the caller's transaction. */
export const removeWorker = (db: ControlPlaneSqlite, workerId: string): void => {
  db.delete(workerHeartbeats).where(eq(workerHeartbeats.worker_id, workerId)).run();
  db.delete(workers).where(eq(workers.worker_id, workerId)).run();
};

/**
 * Whether another process than the one that asks registered this worker. Nobody is another one when
 * either side does not say which process it is: an operator, or an older worker. Joins the caller's transaction.
 */
export const registeredByAnother = (db: ControlPlaneSqlite, workerId: string, instanceId: string | undefined): boolean =>
  instanceId !== undefined &&
  db
    .select({ worker_id: workers.worker_id })
    .from(workers)
    .where(and(eq(workers.worker_id, workerId), ne(workers.instance_id, instanceId)))
    .get() !== undefined;

/** Online, unless an operator drained it. */
const KEEP_DRAINING = sql`CASE WHEN ${workers.status} = 'draining' THEN 'draining' ELSE 'online' END`;

/** The worker registry service on the control-plane database. */
export const makeWorkerRegistry = (db: ControlPlaneSqlite) => ({
  /**
   * Register a worker, or register it again with the new host, name, capabilities, workflows,
   * concurrency and version, keeping its registration time and counters. A worker that starts comes
   * online; one that was running all along (`refresh`) stays drained when it was. False when another
   * process has the name, in which case nothing changes (INV-DISPATCH-050).
   */
  register: ({ instance, ...input }: WorkerRegistration): Effect.Effect<boolean, WorkerRegistryError> =>
    attempt("run", () => {
      const ts = new Date().toISOString();
      const refreshed = {
        host_slug: input.hostSlug,
        name: input.name,
        status: "online",
        capabilities_json: JSON.stringify(input.capabilities),
        workflows_json: JSON.stringify(input.workflows ?? []),
        max_concurrency: input.maxConcurrency ?? 2,
        version: input.version ?? "1.0.0",
        last_heartbeat_at: ts,
        instance_id: instance?.id ?? null,
      } as const;
      const free =
        instance &&
        or(isNull(workers.instance_id), eq(workers.instance_id, instance.id), eq(workers.status, "offline"), lt(workers.last_heartbeat_at, instance.heardSince));
      const saved = db
        .insert(workers)
        .values({ worker_id: input.workerId, ...refreshed, in_flight: 0, cwnd: 1, registered_at: ts })
        .onConflictDoUpdate({
          target: workers.worker_id,
          set: input.refresh ? { ...refreshed, status: KEEP_DRAINING } : { ...refreshed, load_json: null },
          ...(free ? { setWhere: free } : {}),
        })
        .run();
      return Number(saved.changes) > 0;
    }),

  /**
   * Record a heartbeat: the worker is online again unless it is draining, its measurements are
   * updated and a sample joins its rolling history. False when the worker, or this process of it, is
   * not registered, in which case nothing is recorded.
   */
  heartbeat: (workerId: string, beat: WorkerBeat, instanceId?: string): Effect.Effect<boolean, WorkerRegistryError> =>
    attempt("tx", () =>
      db.transaction(
        (tx) => {
          if (registeredByAnother(tx, workerId, instanceId)) return false;
          const ts = new Date().toISOString();
          const updated = tx
            .update(workers)
            .set({
              status: KEEP_DRAINING,
              in_flight: beat.inFlight,
              ...(beat.cwnd !== undefined ? { cwnd: beat.cwnd } : {}),
              ...(beat.ramFreeGb !== undefined ? { ram_free_gb: beat.ramFreeGb } : {}),
              ...(beat.swapUsedMb !== undefined ? { swap_used_mb: beat.swapUsedMb } : {}),
              ...(beat.diskFreeGb !== undefined ? { disk_free_gb: beat.diskFreeGb } : {}),
              ...(beat.load !== undefined ? { load_json: JSON.stringify(beat.load) } : {}),
              last_heartbeat_at: ts,
            })
            .where(eq(workers.worker_id, workerId))
            .run();
          if (Number(updated.changes) === 0) return false;

          tx.insert(workerHeartbeats)
            .values({
              id: newId("hb", 10),
              worker_id: workerId,
              in_flight: beat.inFlight,
              cwnd: beat.cwnd ?? 1,
              ram_free_gb: beat.ramFreeGb ?? null,
              swap_used_mb: beat.swapUsedMb ?? null,
              disk_free_gb: beat.diskFreeGb ?? null,
              recorded_at: ts,
            })
            .run();
          const kept = tx
            .select({ id: workerHeartbeats.id })
            .from(workerHeartbeats)
            .where(eq(workerHeartbeats.worker_id, workerId))
            .orderBy(desc(workerHeartbeats.recorded_at))
            .limit(HEARTBEAT_SAMPLES_KEPT);
          tx.delete(workerHeartbeats)
            .where(and(eq(workerHeartbeats.worker_id, workerId), notInArray(workerHeartbeats.id, kept)))
            .run();
          return true;
        },
        { behavior: "immediate" },
      ),
    ),

  /** Stop a worker taking new runs. False when it, or this process of it, is not registered. */
  drain: (workerId: string, instanceId?: string): Effect.Effect<boolean, WorkerRegistryError> =>
    attempt(
      "run",
      () =>
        !registeredByAnother(db, workerId, instanceId) &&
        Number(
          db
            .update(workers)
            .set({ status: "draining", last_heartbeat_at: new Date().toISOString() })
            .where(eq(workers.worker_id, workerId))
            .run().changes,
        ) > 0,
    ),

  /** Undo a drain, and answer the status it has now: one that is gone stays offline. Undefined when it is not registered. */
  resume: (workerId: string): Effect.Effect<WorkerStatus | undefined, WorkerRegistryError> =>
    attempt("get", () =>
      db
        .update(workers)
        .set({ status: sql`CASE WHEN ${workers.status} = 'draining' THEN 'online' ELSE ${workers.status} END` })
        .where(eq(workers.worker_id, workerId))
        .returning({ status: workers.status })
        .get()?.status,
    ),

  /** Every registered worker, by status, then host, then id. */
  list: (): Effect.Effect<ReadonlyArray<Worker>, WorkerRegistryError> =>
    attempt("all", () =>
      db
        .select()
        .from(workers)
        .orderBy(asc(workers.status), asc(workers.host_slug), asc(workers.worker_id))
        .all()
        .map(({ load_json, ...worker }) => ({ ...worker, load: Option.getOrNull(decodeLoad(load_json)) })),
    ),

  /** The latest heartbeat samples across all workers, oldest first. */
  heartbeatHistory: (): Effect.Effect<ReadonlyArray<WorkerHeartbeat>, WorkerRegistryError> =>
    attempt("all", () =>
      db
        .select()
        .from(workerHeartbeats)
        .orderBy(desc(workerHeartbeats.recorded_at))
        .limit(HEARTBEAT_HISTORY_LIMIT)
        .all()
        .reverse(),
    ),
});

export type WorkerRegistry = ReturnType<typeof makeWorkerRegistry>;
