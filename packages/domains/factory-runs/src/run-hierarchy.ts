/**
 * A run's place in its workflow hierarchy on the control-plane SQLite database: its ancestors,
 * its sub-workflow tree, the Temporal-style activities its stages scheduled, and the attachments
 * uploaded to it.
 */
import { createHash, randomUUID } from "node:crypto";
import { and, asc, eq, max, ne, sql } from "drizzle-orm";
import { Data, Effect, Option, Schema } from "effect";
import { describeSqliteFailure, type ControlPlaneSqlite } from "@tx-agent-kit/runtime";
import { listRunAttachmentArtifacts, type RunArtifact } from "./run-artifacts";
import {
  NEW_RUN_STAGE,
  countChildRuns,
  descendantRuns,
  runBreadcrumb,
  type DescendantRun,
  type RunBreadcrumbNode,
} from "./control-plane-runs";
import { ATTEMPT_ACTIVITY_KIND, holdsRunLease } from "./run-attempts";
import { MAX_WORKFLOW_DEPTH } from "./run-scope";
import { isTerminalRunStatus, type ParentClosePolicy } from "./run-state-machine";
import { factoryRefusal, pinRunManifest } from "./run-version-pin";
import { runActivities } from "./schema";

export type RunActivity = typeof runActivities.$inferSelect;

export interface ChildWorkflowNode extends DescendantRun {
  readonly children: ReadonlyArray<ChildWorkflowNode>;
}

export type RunActivityStatus = "scheduled" | "running" | "completed" | "failed" | "cancelled" | "timed_out";

/** One attempt of an activity a worker reports. A field left out keeps its stored value. */
export interface RunActivityInput {
  readonly activityId?: string | undefined;
  readonly stageId: string;
  readonly activityName: string;
  readonly activityKind?: string | undefined;
  readonly attempt?: number | undefined;
  readonly status: RunActivityStatus;
  readonly workerId?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly childRunId?: string | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly scheduledAt?: string | undefined;
  readonly startedAt?: string | undefined;
  readonly completedAt?: string | undefined;
  readonly durationMs?: number | undefined;
  readonly inputJson?: string | undefined;
  readonly outputJson?: string | undefined;
  readonly failureJson?: string | undefined;
  readonly costMillicents?: number | undefined;
}

/** The worker that claims to hold a run's lease, and the attempt it names. */
export interface RunLeaseHolder {
  readonly workerId: string;
  readonly attempt: number;
}

export class RunHierarchyError extends Data.TaggedError("RunHierarchyError")<{
  readonly code: "conflict" | "db_error";
  readonly message: string;
}> {}

const FINISHED_ACTIVITY_STATUSES: ReadonlyArray<RunActivityStatus> = ["completed", "failed", "cancelled", "timed_out"];

/** A finished activity is final: no write changes it again. */
const isFinishedActivity = (status: string): boolean => FINISHED_ACTIVITY_STATUSES.some((finished) => finished === status);

const newActivityId = (): string => `act_${randomUUID().replace(/-/g, "").slice(0, 12)}`;

/**
 * The attempt number a new activity of a run's stage takes: one past the highest recorded. The
 * run's own attempt records (run-attempts.ts) number claims, not activities, so they do not count.
 */
const nextAttempt = (db: ControlPlaneSqlite, runId: string, stageId: string): number =>
  (db
    .select({ m: max(runActivities.attempt) })
    .from(runActivities)
    .where(
      and(
        eq(runActivities.run_id, runId),
        eq(runActivities.stage_id, stageId),
        ne(runActivities.activity_kind, ATTEMPT_ACTIVITY_KIND),
      ),
    )
    .get()?.m ?? 0) + 1;

export interface ScheduledActivity {
  readonly runId: string;
  readonly stageId: string;
  readonly activityName: string;
  readonly activityKind: string;
  readonly sessionId?: string | null | undefined;
  readonly childRunId?: string | undefined;
  readonly inputJson: string;
  readonly at: string;
}

/**
 * Schedule the next attempt of an activity on a run's stage, in the caller's transaction.
 * Returns the activity's id.
 */
export const scheduleActivity = (db: ControlPlaneSqlite, activity: ScheduledActivity): string => {
  const id = newActivityId();
  db.insert(runActivities)
    .values({
      id,
      run_id: activity.runId,
      stage_id: activity.stageId,
      activity_name: activity.activityName,
      activity_kind: activity.activityKind,
      attempt: nextAttempt(db, activity.runId, activity.stageId),
      status: "scheduled",
      session_id: activity.sessionId ?? null,
      child_run_id: activity.childRunId ?? null,
      scheduled_at: activity.at,
      input_json: activity.inputJson,
      created_at: activity.at,
      updated_at: activity.at,
    })
    .run();
  return id;
};

export interface ChildRunSpawn {
  readonly parentRunId: string;
  readonly parentStageId: string;
  readonly factoryId: string;
  /** The child's id; one is generated when absent. */
  readonly runId?: string | undefined;
  readonly queueId?: string | undefined;
  readonly armId?: string | undefined;
  readonly priority?: "high" | "normal" | "low" | undefined;
  readonly title: string;
  readonly payloadJson: string;
  /** What the child does when the parent closes before it; the configured default when absent. */
  readonly parentClosePolicy?: ParentClosePolicy | undefined;
  /** The child's own opt-in execution timeout in seconds; none when absent. */
  readonly executionTimeoutSec?: number | undefined;
  readonly at: string;
}

/** The spawn's bound, and what it needs from other domains, run inside the spawn's transaction. */
export interface ChildRunSpawnContext {
  /** The most child runs one parent may have (config [runs] max_children_per_run). */
  readonly maxChildrenPerRun: number;
  /** The policy of a child spawned without one (config [runs] parent_close_policy). */
  readonly defaultParentClosePolicy: ParentClosePolicy;
  /** The pinned config of a factory's arm, which travels in the child's manifest. */
  readonly resolveArm: (factoryId: string, armRef: string) => { readonly armId: string; readonly config: Schema.JsonObject };
  /** Create the child's intake queue unless it exists: claim only takes runs whose queue exists. */
  readonly ensureQueue: (queueId: string) => void;
}

export interface SpawnedChildRun {
  readonly childRunId: string;
  readonly parentRunId: string;
  readonly parentStageId: string;
  readonly rootRunId: string;
  readonly depth: number;
  readonly activityId: string;
  readonly status: string;
}

export type ChildRunSpawnResult =
  /** `created` is false when the spawn repeated an earlier one and returned its child. */
  | { readonly ok: true; readonly created: boolean; readonly child: SpawnedChildRun }
  | { readonly ok: false; readonly code: "not_found" | "bad_request" | "conflict"; readonly message: string };

const SpawnParentRows = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    factory_id: Schema.String,
    queue_id: Schema.String,
    arm_id: Schema.String,
    status: Schema.String,
    root_run_id: Schema.NullOr(Schema.String),
    depth: Schema.Number,
  }),
);
const IdRows = Schema.Array(Schema.Struct({ id: Schema.String }));
const SpawnedChildRows = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    status: Schema.String,
    activity_id: Schema.String,
  }),
);
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

/** A payload's JSON object (or array); anything else is an empty object. */
const payloadOf = (payloadJson: string): Schema.Json =>
  Option.getOrElse(
    Option.filter(decodeJson(payloadJson), (value) => typeof value === "object" && value !== null),
    () => ({}),
  );

/**
 * Create a queued child run under a parent run's stage and the parent's child_workflow activity
 * that waits on it, in the caller's transaction. The child is pinned to its factory's definition
 * and stores its parent-close policy (the configured default unless the spawn names one).
 * A finished parent spawns nothing (conflict); a spawn of a factory without a workflow, past
 * MAX_WORKFLOW_DEPTH or past the per-parent maximum is a bad_request. A repeat (the same child id and input, or no id and the same parent
 * stage and input) returns the child it made, whatever its status, and creates nothing; the same
 * id with another input is a conflict.
 */
export const spawnChildRun = (
  db: ControlPlaneSqlite,
  spawn: ChildRunSpawn,
  context: ChildRunSpawnContext,
): ChildRunSpawnResult => {
  const [parent] = Schema.decodeUnknownSync(SpawnParentRows)(
    db.all(sql`SELECT id, factory_id, queue_id, arm_id, status, root_run_id, depth
      FROM factory_runs WHERE id = ${spawn.parentRunId}`),
  );
  if (!parent) return { ok: false, code: "not_found", message: `Parent run "${spawn.parentRunId}" not found` };
  if (isTerminalRunStatus(parent.status)) {
    return { ok: false, code: "conflict", message: `Parent run "${parent.id}" is ${parent.status}: it can spawn no children` };
  }

  const depth = parent.depth + 1;
  const rootRunId = parent.root_run_id ?? parent.id;
  const child = (created: boolean, childRunId: string, activityId: string, status: string): ChildRunSpawnResult => ({
    ok: true,
    created,
    child: { childRunId, parentRunId: parent.id, parentStageId: spawn.parentStageId, rootRunId, depth, activityId, status },
  });

  // A repeat names the same child id with the same input, or no id and the same parent stage and input.
  const inputSha256 = createHash("sha256")
    .update(`${spawn.parentRunId}:${spawn.parentStageId}:${spawn.factoryId}:${spawn.title}:${spawn.payloadJson}`)
    .digest("hex");
  const [existing] = Schema.decodeUnknownSync(SpawnedChildRows)(
    db.all(sql`SELECT r.id, r.status, a.id AS activity_id
      FROM factory_runs r
      JOIN run_activities a ON a.run_id = r.parent_run_id AND a.child_run_id = r.id AND a.activity_kind = 'child_workflow'
      WHERE r.parent_run_id = ${parent.id} AND r.parent_stage_id = ${spawn.parentStageId}
        AND r.input_sha256 = ${inputSha256} ${spawn.runId === undefined ? sql`` : sql`AND r.id = ${spawn.runId}`}
      ORDER BY r.created_at, a.created_at
      LIMIT 1`),
  );
  if (existing) return child(false, existing.id, existing.activity_id, existing.status);
  if (
    spawn.runId !== undefined &&
    Schema.decodeUnknownSync(IdRows)(db.all(sql`SELECT id FROM factory_runs WHERE id = ${spawn.runId}`)).length > 0
  ) {
    return { ok: false, code: "conflict", message: `Run "${spawn.runId}" already exists with another parent or input` };
  }

  // Nothing would ever carry the child out, and its parent would wait for good.
  const refusal = factoryRefusal(db, spawn.factoryId);
  if (refusal !== undefined) return { ok: false, code: "bad_request", message: refusal };
  if (depth > MAX_WORKFLOW_DEPTH) {
    return {
      ok: false,
      code: "bad_request",
      message: `Sub-workflow depth ${depth} exceeds maximum allowed depth (${MAX_WORKFLOW_DEPTH})`,
    };
  }
  const children = countChildRuns(db, parent.id);
  if (children >= context.maxChildrenPerRun) {
    return {
      ok: false,
      code: "bad_request",
      message: `Run "${parent.id}" already has ${children} child runs, the maximum of ${context.maxChildrenPerRun}`,
    };
  }
  const queueId = spawn.queueId ?? parent.queue_id;
  // A child of another factory does not inherit the parent's arm: arms belong to one factory.
  const { armId, config } = context.resolveArm(
    spawn.factoryId,
    spawn.armId ?? (spawn.factoryId === parent.factory_id ? parent.arm_id : "auto"),
  );
  const childRunId = spawn.runId ?? `run_${randomUUID().replace(/-/g, "").slice(0, 12)}`;

  context.ensureQueue(queueId);
  const manifestJson = pinRunManifest(
    db,
    spawn.factoryId,
    JSON.stringify({
      runId: childRunId,
      factoryId: spawn.factoryId,
      parentRunId: spawn.parentRunId,
      parentStageId: spawn.parentStageId,
      rootRunId,
      depth,
      armId,
      title: spawn.title,
      payloadJson: spawn.payloadJson,
      // The worker renders from config (the arm) overlaid by payload.
      config,
      payload: payloadOf(spawn.payloadJson),
      createdAt: spawn.at,
    }),
  );
  db.run(sql`INSERT INTO factory_runs
    (id, factory_id, queue_id, arm_id, title, status, current_stage, priority, input_sha256, manifest_json,
     parent_run_id, parent_stage_id, root_run_id, depth, parent_close_policy, execution_timeout_sec, created_at, updated_at)
    VALUES (${childRunId}, ${spawn.factoryId}, ${queueId}, ${armId}, ${spawn.title}, 'queued', ${NEW_RUN_STAGE},
      ${spawn.priority ?? "normal"}, ${inputSha256}, ${manifestJson}, ${spawn.parentRunId}, ${spawn.parentStageId},
      ${rootRunId}, ${depth}, ${spawn.parentClosePolicy ?? context.defaultParentClosePolicy},
      ${spawn.executionTimeoutSec ?? null}, ${spawn.at}, ${spawn.at})`);

  const activityId = scheduleActivity(db, {
    runId: spawn.parentRunId,
    stageId: spawn.parentStageId,
    activityName: `subworkflow:${spawn.factoryId}`,
    activityKind: "child_workflow",
    childRunId,
    inputJson: spawn.payloadJson,
    at: spawn.at,
  });
  return child(true, childRunId, activityId, "queued");
};

const buildChildTree = (
  parentId: string,
  runs: ReadonlyArray<DescendantRun>,
  visited: Set<string>,
): ReadonlyArray<ChildWorkflowNode> =>
  runs
    .filter((run) => run.parent_run_id === parentId && !visited.has(run.id))
    .map((run) => {
      visited.add(run.id);
      return { ...run, children: buildChildTree(run.id, runs, visited) };
    });

const attempt = <A>(op: string, body: () => A): Effect.Effect<A, RunHierarchyError> =>
  Effect.try({
    try: body,
    catch: (err) => new RunHierarchyError(describeSqliteFailure(op, err instanceof Error ? err : String(err))),
  });

/** The run hierarchy service on the control-plane database. */
export const makeRunHierarchy = (db: ControlPlaneSqlite) => ({
  /** The run and its ancestors, root first. */
  breadcrumb: (runId: string): Effect.Effect<ReadonlyArray<RunBreadcrumbNode>, RunHierarchyError> =>
    attempt("all", () => runBreadcrumb(db, runId)),

  /** The run's sub-workflows as a tree, MAX_WORKFLOW_DEPTH levels deep at most. */
  childrenTree: (runId: string): Effect.Effect<ReadonlyArray<ChildWorkflowNode>, RunHierarchyError> =>
    attempt("all", () => buildChildTree(runId, descendantRuns(db, runId, MAX_WORKFLOW_DEPTH), new Set([runId]))),

  countDirectChildren: (runId: string): Effect.Effect<number, RunHierarchyError> =>
    attempt("get", () => countChildRuns(db, runId)),

  /** A run's activities in the order they ran; for one stage, by attempt. */
  listActivities: (runId: string, stageId?: string): Effect.Effect<ReadonlyArray<RunActivity>, RunHierarchyError> =>
    attempt("all", () =>
      db
        .select()
        .from(runActivities)
        .where(and(eq(runActivities.run_id, runId), stageId ? eq(runActivities.stage_id, stageId) : undefined))
        .orderBy(
          ...(stageId
            ? [asc(runActivities.attempt), asc(runActivities.scheduled_at)]
            : [asc(runActivities.scheduled_at), asc(runActivities.attempt)]),
        )
        .all(),
    ),

  /**
   * Record an attempt of an activity, or update the run's activity with that id. Entering
   * `running` stamps the start time and a finished status the completion time, unless given.
   * Only the worker holding the run's lease for its current attempt may write (INV-DUR-028), and a
   * finished activity (completed, failed, cancelled, timed_out) refuses every write (INV-DUR-027):
   * either refusal is a conflict and writes nothing.
   */
  upsertActivity: (
    runId: string,
    input: RunActivityInput,
    holder: RunLeaseHolder,
  ): Effect.Effect<RunActivity, RunHierarchyError> =>
    attempt("tx", () =>
      db.transaction(
        (tx): RunActivity | { readonly refused: string } => {
          const ts = new Date().toISOString();
          if (!holdsRunLease(tx, { runId, ...holder, at: ts })) {
            return {
              refused: `Worker "${holder.workerId}" does not hold the lease of run "${runId}" for attempt ${holder.attempt}`,
            };
          }
          const id = input.activityId ?? newActivityId();
          const startedAt = input.startedAt ?? (input.status === "running" ? ts : undefined);
          const completedAt = input.completedAt ?? (isFinishedActivity(input.status) ? ts : undefined);
          const existing = tx
            .select({ id: runActivities.id, status: runActivities.status })
            .from(runActivities)
            .where(and(eq(runActivities.id, id), eq(runActivities.run_id, runId)))
            .get();

          if (existing && isFinishedActivity(existing.status)) {
            return { refused: `Activity "${id}" is already ${existing.status}: a finished activity cannot change` };
          }
          if (!existing) {
            return tx
              .insert(runActivities)
              .values({
                id,
                run_id: runId,
                stage_id: input.stageId,
                activity_name: input.activityName,
                activity_kind: input.activityKind ?? "activity",
                attempt: input.attempt ?? nextAttempt(tx, runId, input.stageId),
                status: input.status,
                worker_id: input.workerId ?? null,
                session_id: input.sessionId ?? null,
                child_run_id: input.childRunId ?? null,
                idempotency_key: input.idempotencyKey ?? null,
                scheduled_at: input.scheduledAt ?? ts,
                started_at: startedAt ?? null,
                completed_at: completedAt ?? null,
                duration_ms: input.durationMs ?? null,
                input_json: input.inputJson ?? "{}",
                output_json: input.outputJson ?? null,
                failure_json: input.failureJson ?? null,
                cost_millicents: input.costMillicents ?? 0,
                created_at: ts,
                updated_at: ts,
              })
              .returning()
              .get();
          }
          return tx
            .update(runActivities)
            .set({
              status: input.status,
              ...(input.workerId !== undefined ? { worker_id: input.workerId } : {}),
              ...(input.sessionId !== undefined ? { session_id: input.sessionId } : {}),
              ...(input.childRunId !== undefined ? { child_run_id: input.childRunId } : {}),
              ...(startedAt !== undefined ? { started_at: startedAt } : {}),
              ...(completedAt !== undefined ? { completed_at: completedAt } : {}),
              ...(input.durationMs !== undefined ? { duration_ms: input.durationMs } : {}),
              ...(input.inputJson !== undefined ? { input_json: input.inputJson } : {}),
              ...(input.outputJson !== undefined ? { output_json: input.outputJson } : {}),
              ...(input.failureJson !== undefined ? { failure_json: input.failureJson } : {}),
              ...(input.costMillicents !== undefined ? { cost_millicents: input.costMillicents } : {}),
              updated_at: ts,
            })
            .where(and(eq(runActivities.id, id), eq(runActivities.run_id, runId)))
            .returning()
            .get();
        },
        { behavior: "immediate" },
      ),
    ).pipe(
      Effect.flatMap((written) =>
        "refused" in written
          ? Effect.fail(new RunHierarchyError({ code: "conflict", message: written.refused }))
          : Effect.succeed(written),
      ),
    ),

  /** The images and clips uploaded to a run, oldest first. */
  listAttachments: (runId: string): Effect.Effect<ReadonlyArray<RunArtifact>, RunHierarchyError> =>
    attempt("all", () => listRunAttachmentArtifacts(db, runId)),
});

export type RunHierarchy = ReturnType<typeof makeRunHierarchy>;
