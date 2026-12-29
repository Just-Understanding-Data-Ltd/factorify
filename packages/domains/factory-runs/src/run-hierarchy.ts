/**
 * A run's place in its workflow hierarchy on the control-plane SQLite database: its ancestors,
 * its sub-workflow tree, the Temporal-style activities its stages scheduled, and the attachments
 * uploaded to it.
 */
import { createHash } from "node:crypto";
import { and, asc, eq, inArray, max, ne } from "drizzle-orm";
import { type Effect, Option, Schema } from "effect";
import { attempt, type ControlPlaneError, type ControlPlaneSqlite, decodeJson, newHexId, refuse } from "@factorify/runtime";
import type { ParentClosePolicy } from "@factorify/sdk/protocol";
import { listRunAttachmentArtifacts, type RunArtifact } from "./run-artifacts";
import { inputMisfit } from "./factory-schemas";
import { NEW_RUN_STAGE, countChildRuns, descendantRuns, runBreadcrumb, runStatus } from "./control-plane-runs";
import { ATTEMPT_ACTIVITY_KIND } from "./run-attempts";
import { findTwin, twinRefusal } from "./run-inputs";
import type { ChildWorkflowSpawnInput } from "./run-requests";
import { MAX_WORKFLOW_DEPTH } from "./run-scope";
import { isTerminalRunStatus } from "./run-status";
import type { ChildWorkflowNode, DescendantRun, RunBreadcrumbNode } from "./run-tree-schema";
import { factoryRefusal, pinRunManifest } from "./run-version-pin";
import { workspaceRefusal } from "./run-workspace";
import { workspaceStartRefusal } from "./workspace-budget";
import { factoryRuns, runActivities } from "./schema";

export type RunActivity = typeof runActivities.$inferSelect;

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

/** A parent run's wait, at one of its stages, for a child run of this factory. */
interface ChildWait {
  readonly runId: string;
  readonly stageId: string;
  readonly factoryId: string;
  readonly childRunId: string;
  readonly inputJson: string;
  readonly at: string;
}

/** Schedule the activity that waits on a child run, in the caller's transaction. Returns its id. */
const scheduleChild = (db: ControlPlaneSqlite, { runId, stageId, factoryId, childRunId, inputJson, at }: ChildWait): string => {
  const id = newHexId("act");
  db.insert(runActivities)
    .values({
      id,
      run_id: runId,
      stage_id: stageId,
      activity_name: `subworkflow:${factoryId}`,
      activity_kind: "child_workflow",
      attempt: nextAttempt(db, runId, stageId),
      status: "scheduled",
      child_run_id: childRunId,
      scheduled_at: at,
      input_json: inputJson,
      created_at: at,
      updated_at: at,
    })
    .run();
  return id;
};

export interface ChildRunSpawn extends ChildWorkflowSpawnInput {
  readonly parentRunId: string;
  readonly at: string;
}

/** The spawn's bound, and what it needs from other domains, run inside the spawn's transaction. */
export interface ChildRunSpawnContext {
  /** The most child runs one parent may have (config [runs] max_children_per_run). */
  readonly maxChildrenPerRun: number;
  /** The policy of a child spawned without one (config [runs] parent_close_policy). */
  readonly defaultParentClosePolicy: ParentClosePolicy;
  /** The pinned config of a factory's arm and why it is this one, which travel in the child's manifest. */
  readonly resolveArm: (factoryId: string, armRef: string) => { readonly armId: string; readonly config: Schema.JsonObject; readonly why: Schema.JsonObject };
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

interface ChildRunSpawned {
  /** False when the spawn repeated an earlier one and returned its child. */
  readonly created: boolean;
  readonly child: SpawnedChildRun;
}

/** A payload's JSON object (or array); anything else is an empty object. */
const payloadOf = (payloadJson: string): Schema.Json =>
  Option.getOrElse(
    Option.filter(decodeJson(payloadJson), (value) => typeof value === "object" && value !== null),
    () => ({}),
  );

/**
 * Create a queued child run under a parent run's stage and the parent's child_workflow activity
 * that waits on it, in the caller's transaction. The child is pinned to its factory's definition
 * and stores its parent-close policy (the configured default unless the spawn names one). It belongs to the
 * workspace of its parent, unless the spawn names another.
 * A finished parent spawns nothing new (conflict); a spawn of a factory without a workflow, with an input that
 * the workflow cannot read, past MAX_WORKFLOW_DEPTH or past the per-parent maximum is a bad_request. A repeat (the same child id and input, or no id and the same parent
 * stage and input) returns the child it made, whatever its status, and creates nothing; the same
 * id with another input is a conflict.
 */
export const spawnChildRun = (
  db: ControlPlaneSqlite,
  spawn: ChildRunSpawn,
  context: ChildRunSpawnContext,
): ChildRunSpawned | ControlPlaneError => {
  const parent = db
    .select({
      id: factoryRuns.id,
      factory_id: factoryRuns.factory_id,
      queue_id: factoryRuns.queue_id,
      arm_id: factoryRuns.arm_id,
      status: factoryRuns.status,
      root_run_id: factoryRuns.root_run_id,
      depth: factoryRuns.depth,
      workspace_id: factoryRuns.workspace_id,
    })
    .from(factoryRuns)
    .where(eq(factoryRuns.id, spawn.parentRunId))
    .get();
  if (!parent) return refuse("not_found", `Parent run "${spawn.parentRunId}" not found`);
  const depth = parent.depth + 1;
  const rootRunId = parent.root_run_id ?? parent.id;
  const child = (created: boolean, childRunId: string, activityId: string, status: string): ChildRunSpawned => ({
    created,
    child: { childRunId, parentRunId: parent.id, parentStageId: spawn.parentStageId, rootRunId, depth, activityId, status },
  });

  // A repeat names the same child id with the same input, or no id and the same parent stage and input.
  const inputSha256 = createHash("sha256")
    .update(`${spawn.parentRunId}:${spawn.parentStageId}:${spawn.factoryId}:${spawn.title}:${spawn.payloadJson}`)
    .digest("hex");
  const existing = db
    .select({ id: factoryRuns.id, status: factoryRuns.status, activity_id: runActivities.id })
    .from(factoryRuns)
    .innerJoin(
      runActivities,
      and(eq(runActivities.run_id, factoryRuns.parent_run_id), eq(runActivities.child_run_id, factoryRuns.id), eq(runActivities.activity_kind, "child_workflow")),
    )
    .where(
      and(
        eq(factoryRuns.parent_run_id, parent.id),
        eq(factoryRuns.parent_stage_id, spawn.parentStageId),
        eq(factoryRuns.input_sha256, inputSha256),
        spawn.runId === undefined ? undefined : eq(factoryRuns.id, spawn.runId),
      ),
    )
    .orderBy(asc(factoryRuns.created_at), asc(runActivities.created_at))
    .limit(1)
    .get();
  if (existing) return child(false, existing.id, existing.activity_id, existing.status);
  if (spawn.runId !== undefined && runStatus(db, spawn.runId) !== null) {
    return refuse("conflict", `Run "${spawn.runId}" already exists with another parent or input`);
  }
  const twin = spawn.runId === undefined ? undefined : findTwin(db, spawn.runId);
  if (spawn.runId !== undefined && twin !== undefined) return refuse("conflict", twinRefusal(spawn.runId, twin));
  if (isTerminalRunStatus(parent.status)) {
    return refuse("conflict", `Parent run "${parent.id}" is ${parent.status}: it can spawn no children`);
  }

  // Nothing would ever carry the child out, and its parent would wait for good.
  const refusal = factoryRefusal(db, spawn.factoryId) ?? workspaceRefusal(spawn.workspaceId);
  if (refusal !== undefined) return refuse("bad_request", refusal);
  // A child is a run of its workspace as any other: none is started once the month is spent (INV-DISPATCH-120).
  const overBudget = workspaceStartRefusal(db, spawn.workspaceId ?? parent.workspace_id, spawn.at);
  if (overBudget !== undefined) return overBudget;
  const misfit = inputMisfit(db, spawn.factoryId)(Option.getOrElse(decodeJson(spawn.payloadJson), () => ({})));
  if (misfit !== undefined) return refuse("bad_request", `The input ${misfit}`);
  if (depth > MAX_WORKFLOW_DEPTH) {
    return refuse("bad_request", `Sub-workflow depth ${depth} exceeds maximum allowed depth (${MAX_WORKFLOW_DEPTH})`);
  }
  const children = countChildRuns(db, parent.id);
  if (children >= context.maxChildrenPerRun) {
    return refuse("bad_request", `Run "${parent.id}" already has ${children} child runs, the maximum of ${context.maxChildrenPerRun}`);
  }
  const queueId = spawn.queueId ?? parent.queue_id;
  // A child of another factory does not inherit the parent's arm: arms belong to one factory.
  const { armId, config, why } = context.resolveArm(
    spawn.factoryId,
    spawn.armId ?? (spawn.factoryId === parent.factory_id ? parent.arm_id : "auto"),
  );
  const childRunId = spawn.runId ?? newHexId("run");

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
      ...why,
      title: spawn.title,
      payloadJson: spawn.payloadJson,
      // The worker renders from config (the arm) overlaid by payload.
      config,
      payload: payloadOf(spawn.payloadJson),
      createdAt: spawn.at,
    }),
  );
  db.insert(factoryRuns)
    .values({
      id: childRunId,
      factory_id: spawn.factoryId,
      queue_id: queueId,
      arm_id: armId,
      title: spawn.title,
      input_sha256: inputSha256,
      status: "queued",
      current_stage: NEW_RUN_STAGE,
      priority: spawn.priority,
      manifest_json: manifestJson,
      parent_run_id: spawn.parentRunId,
      parent_stage_id: spawn.parentStageId,
      root_run_id: rootRunId,
      depth,
      parent_close_policy: spawn.parentClosePolicy ?? context.defaultParentClosePolicy,
      execution_timeout_sec: spawn.executionTimeoutSec,
      // A child belongs where its parent does, unless whoever starts it names another workspace (INV-DISPATCH-118).
      workspace_id: spawn.workspaceId ?? parent.workspace_id,
      created_at: spawn.at,
      updated_at: spawn.at,
    })
    .run();

  const activityId = scheduleChild(db, {
    runId: spawn.parentRunId,
    stageId: spawn.parentStageId,
    factoryId: spawn.factoryId,
    childRunId,
    inputJson: spawn.payloadJson,
    at: spawn.at,
  });
  return child(true, childRunId, activityId, "queued");
};

/** Show that a parent waits again for a child run it already has. The activity that says how it ended before is kept. */
export const awaitChildAgain = (db: ControlPlaneSqlite, wait: ChildWait): void => {
  const open = db
    .select({ id: runActivities.id })
    .from(runActivities)
    .where(and(eq(runActivities.child_run_id, wait.childRunId), eq(runActivities.activity_kind, "child_workflow"), inArray(runActivities.status, ["scheduled", "running"])))
    .get();
  if (!open) scheduleChild(db, wait);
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

/** The run hierarchy service on the control-plane database. */
export const makeRunHierarchy = (db: ControlPlaneSqlite) => ({
  /** The run and its ancestors, root first. */
  breadcrumb: (runId: string): Effect.Effect<ReadonlyArray<RunBreadcrumbNode>, ControlPlaneError> =>
    attempt("all", () => runBreadcrumb(db, runId)),

  /** The run's sub-workflows as a tree, MAX_WORKFLOW_DEPTH levels deep at most. */
  childrenTree: (runId: string): Effect.Effect<ReadonlyArray<ChildWorkflowNode>, ControlPlaneError> =>
    attempt("all", () => buildChildTree(runId, descendantRuns(db, runId, MAX_WORKFLOW_DEPTH), new Set([runId]))),

  countDirectChildren: (runId: string): Effect.Effect<number, ControlPlaneError> =>
    attempt("get", () => countChildRuns(db, runId)),

  /** A run's activities in the order they ran; for one stage, by attempt. */
  listActivities: (runId: string, stageId?: string): Effect.Effect<ReadonlyArray<RunActivity>, ControlPlaneError> =>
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

  /** The images and clips uploaded to a run, oldest first. */
  listAttachments: (runId: string): Effect.Effect<ReadonlyArray<RunArtifact>, ControlPlaneError> =>
    attempt("all", () => listRunAttachmentArtifacts(db, runId)),
});

export type RunHierarchy = ReturnType<typeof makeRunHierarchy>;
