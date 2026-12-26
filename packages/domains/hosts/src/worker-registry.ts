/**
 * The worker registry on the control-plane SQLite database: registration, heartbeats, draining
 * and removal. Claiming and lease reclaim run inside the caller's transaction on factory_runs
 * and use the free functions here for the worker side.
 */
import { and, asc, eq, gt, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import { type Effect, Option, Schema } from "effect";
import { attempt, type ControlPlaneError, type ControlPlaneSqlite, countOf, inTransaction, parseStrings } from "@factorify/runtime";
import { workers } from "./schema";
import type { WorkerHeartbeatInput, WorkerRegisterInput } from "./worker-inputs";
import { WorkerLoadSchema } from "./worker-load";
import type { Worker } from "./worker-schema";

type WorkerStatus = Worker["status"];

interface WorkerRegistration extends Omit<WorkerRegisterInput, "instanceId"> {
  /** The process that registers. Another one keeps the name while it was heard since `heardSince`. */
  readonly instance?: { readonly id: string; readonly heardSince: string } | undefined;
}

type WorkerBeat = Omit<WorkerHeartbeatInput, "instanceId">;

const decodeLoad = Schema.decodeUnknownOption(Schema.fromJsonString(WorkerLoadSchema));

/** What claim checks about a worker: its registration and how many leases it already holds. */
export interface WorkerClaimProfile {
  readonly status: WorkerStatus;
  /** The process that it is; null when it does not say. */
  readonly instanceId: string | null;
  /** The capabilities it registered: the only ones claim trusts. */
  readonly capabilities: ReadonlyArray<string>;
  /** The typed workflows it registered, each `name@version`. */
  readonly workflows: ReadonlyArray<string>;
  readonly maxConcurrency: number;
  /** Runs it holds a lease on that are still running. */
  readonly runningLeases: number;
}

/**
 * The worker's claim profile, or undefined when it is not registered. Joins the caller's transaction. Its running
 * leases are counted in SQL text, so that this domain does not depend on the one of the runs.
 */
export const workerClaimProfile = (db: ControlPlaneSqlite, workerId: string): WorkerClaimProfile | undefined => {
  const worker = db
    .select({
      status: workers.status,
      instance_id: workers.instance_id,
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
    instanceId: worker.instance_id,
    capabilities: parseStrings(worker.capabilities_json),
    workflows: parseStrings(worker.workflows_json),
    maxConcurrency: worker.max_concurrency,
    runningLeases: countOf(db, sql`SELECT COUNT(*) AS n FROM factory_runs WHERE leased_by_worker = ${workerId} AND status = 'running'`),
  };
};

/** All registered workers, also those that are away for now: which process each is, if it says so, and its workflows, each as `name@version`. */
export const workerProcesses = (db: ControlPlaneSqlite) =>
  db
    .select({ workerId: workers.worker_id, instanceId: workers.instance_id, workflows: workers.workflows_json })
    .from(workers)
    .orderBy(asc(workers.worker_id))
    .all()
    .map(({ workflows, ...worker }) => ({ ...worker, workflows: parseStrings(workflows) }));

/** The online workers that list this workflow, as `name@version`, and this capability, by their ids. */
export const workersOffering = (db: ControlPlaneSqlite, { workflow, capability }: { readonly workflow: string; readonly capability: string }): ReadonlyArray<string> =>
  db
    .select({ id: workers.worker_id, capabilities: workers.capabilities_json, workflows: workers.workflows_json })
    .from(workers)
    .where(eq(workers.status, "online"))
    .orderBy(asc(workers.worker_id))
    .all()
    .flatMap(({ id, capabilities, workflows }) => (parseStrings(capabilities).includes(capability) && parseStrings(workflows).includes(workflow) ? [id] : []));

/** A machine whose worker is online, with what its disk held when a worker on it last said. */
export interface MachineSpace {
  readonly host: string;
  /** Null when no worker on it measured its disk. */
  readonly freeGb: number | null;
  readonly totalGb: number | null;
  readonly heardAt: string;
}

/**
 * The machines that an online worker offers as a capability that begins with `prefix`, and that has this workflow, each
 * once, with the disk that the worker on it that was heard last told of.
 */
export const machinesOffering = (db: ControlPlaneSqlite, { workflow, prefix }: { readonly workflow: string; readonly prefix: string }): ReadonlyArray<MachineSpace> => {
  const byHost = new Map<string, MachineSpace>();
  const rows = db
    .select({ capabilities: workers.capabilities_json, workflows: workers.workflows_json, freeGb: workers.disk_free_gb, loadJson: workers.load_json, heardAt: workers.last_heartbeat_at })
    .from(workers)
    .where(eq(workers.status, "online"))
    .all();
  for (const { capabilities, workflows, freeGb, loadJson, heardAt } of rows) {
    if (!parseStrings(workflows).includes(workflow)) continue;
    const totalGb = Option.getOrUndefined(decodeLoad(loadJson ?? ""))?.diskTotalGb ?? null;
    for (const capability of parseStrings(capabilities)) {
      if (!capability.startsWith(prefix) || capability.length === prefix.length) continue;
      const host = capability.slice(prefix.length);
      const before = byHost.get(host);
      if (before === undefined || before.heardAt < heardAt) byHost.set(host, { host, freeGb, totalGb, heardAt });
    }
  }
  return [...byHost.values()].sort((one, other) => one.host.localeCompare(other.host));
};

/** Whether any registered worker lists this workflow, as `name@version`, also one that is away for now. */
export const someWorkerHas = (db: ControlPlaneSqlite, workflow: string): boolean => workerProcesses(db).some(({ workflows }) => workflows.includes(workflow));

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

/** Count the workers that were heard of later than now, by a clock that was ahead, as heard of now. Joins the caller's transaction. */
export const putBackHeartbeats = (db: ControlPlaneSqlite, now: string): void => {
  db.update(workers).set({ last_heartbeat_at: now }).where(gt(workers.last_heartbeat_at, now)).run();
};

/** Whether it was drained and not resumed since, also when it went offline after that. */
const IS_DRAINED = sql`(${workers.status} = 'draining' OR ${workers.drained})`;

/** Mark a worker offline, and remember whether it was drained. Joins the caller's transaction. */
export const markWorkerOffline = (db: ControlPlaneSqlite, workerId: string): void => {
  db.update(workers).set({ status: "offline", drained: IS_DRAINED }).where(eq(workers.worker_id, workerId)).run();
};

/** Delete a worker. Joins the caller's transaction. */
export const removeWorker = (db: ControlPlaneSqlite, workerId: string): void => {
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

/** Online, unless an operator drained it (INV-DISPATCH-099). */
const KEEP_DRAINING = sql`CASE WHEN ${IS_DRAINED} THEN 'draining' ELSE 'online' END`;

/** The worker registry service on the control-plane database. */
export const makeWorkerRegistry = (db: ControlPlaneSqlite) => ({
  /**
   * Register a worker, or register it again with what it says now, keeping its registration time and
   * counters. A worker that starts comes online; one that was running all along (`refresh`) stays drained
   * when it was. False when another process has the name, in which case nothing changes (INV-DISPATCH-050).
   */
  register: ({ instance, ...input }: WorkerRegistration): Effect.Effect<boolean, ControlPlaneError> =>
    attempt("run", () => {
      const ts = new Date().toISOString();
      const refreshed = {
        host_slug: input.hostSlug,
        name: input.name,
        status: "online",
        capabilities_json: JSON.stringify(input.capabilities),
        workflows_json: JSON.stringify(input.workflows ?? []),
        max_concurrency: input.maxConcurrency,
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
          set: input.refresh ? { ...refreshed, status: KEEP_DRAINING } : { ...refreshed, drained: false, load_json: null },
          ...(free ? { setWhere: free } : {}),
        })
        .run();
      return Number(saved.changes) > 0;
    }),

  /**
   * Record a heartbeat: the worker is online again unless it is drained, and its measurements are
   * updated. False when the worker, or this process of it, is not registered, in which case nothing
   * is recorded.
   */
  heartbeat: (workerId: string, beat: WorkerBeat, instanceId?: string): Effect.Effect<boolean, ControlPlaneError> =>
    inTransaction(db, (tx) => {
      if (registeredByAnother(tx, workerId, instanceId)) return false;
      const updated = tx
        .update(workers)
        .set({
          status: KEEP_DRAINING,
          in_flight: beat.inFlight,
          cwnd: beat.cwnd,
          ram_free_gb: beat.ramFreeGb,
          swap_used_mb: beat.swapUsedMb,
          disk_free_gb: beat.diskFreeGb,
          load_json: beat.load && JSON.stringify(beat.load),
          last_heartbeat_at: new Date().toISOString(),
        })
        .where(eq(workers.worker_id, workerId))
        .run();
      return Number(updated.changes) > 0;
    }),

  /** Stop a worker taking new runs. False when it, or this process of it, is not registered. */
  drain: (workerId: string, instanceId?: string): Effect.Effect<boolean, ControlPlaneError> =>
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
  resume: (workerId: string): Effect.Effect<WorkerStatus | undefined, ControlPlaneError> =>
    attempt("get", () =>
      db
        .update(workers)
        .set({ drained: false, status: sql`CASE WHEN ${workers.status} = 'draining' THEN 'online' ELSE ${workers.status} END` })
        .where(eq(workers.worker_id, workerId))
        .returning({ status: workers.status })
        .get()?.status,
    ),

  /** Every registered worker, by status, then host, then id. */
  list: (): Effect.Effect<ReadonlyArray<Worker>, ControlPlaneError> =>
    attempt("all", () =>
      db
        .select()
        .from(workers)
        .orderBy(asc(workers.status), asc(workers.host_slug), asc(workers.worker_id))
        .all()
        .map(({ load_json, ...worker }) => ({ ...worker, load: Option.getOrNull(decodeLoad(load_json)) })),
    ),
});

export type WorkerRegistry = ReturnType<typeof makeWorkerRegistry>;
