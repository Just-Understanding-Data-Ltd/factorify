/**
 * Control-plane factory_runs operations that run creation (schedules, webhooks, arm selection) and
 * the run hierarchy need. They take the caller's Drizzle handle, so they join its transaction.
 */
import { createHash } from "node:crypto";
import { and, eq, inArray, like, sql } from "drizzle-orm";
import { Schema } from "effect";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import {
  factoryPassThresholdSql,
  RUN_AI_PASSED_SQL,
  RUN_HAS_PENDING_APPROVAL_SQL,
  RUN_MANIFEST_IN_LIST_SQL,
  RUN_PASS_THRESHOLD_SQL,
  runAiPassed,
  runStatus,
} from "./run-sql";
import { CLEAR_RUN_LEASE, transitionRun, type RunTransitionResult } from "./run-state-machine";

export {
  factoryPassThresholdSql,
  RUN_AI_PASSED_SQL,
  RUN_HAS_PENDING_APPROVAL_SQL,
  RUN_MANIFEST_IN_LIST_SQL,
  RUN_PASS_THRESHOLD_SQL,
  runAiPassed,
  runStatus,
};
import { topicTitle } from "./run-inputs";
import { OPEN_RUN_STATUSES, type RunPriority } from "./run-status";
import { DescendantRun, RunBreadcrumbNode } from "./run-tree-schema";
import { pinRunManifest } from "./run-version-pin";
import { factoryRuns } from "./schema";

/**
 * Every open run a schedule created (any status that is not terminal, sleeping and paused
 * included): a batch is in flight until all its runs finish.
 */
export const activeScheduleRunIds = (db: ControlPlaneSqlite, scheduleId: string): ReadonlyArray<string> =>
  db
    .select({ id: factoryRuns.id })
    .from(factoryRuns)
    .where(and(like(factoryRuns.id, "run_sched_%"), sql`json_extract(${factoryRuns.manifest_json}, '$.scheduleId') = ${scheduleId}`, inArray(factoryRuns.status, [...OPEN_RUN_STATUSES])))
    .all()
    .map(({ id }) => id);

/** The input hash of a proposed topic: the same topic in another case or spacing is the same topic. */
export const computeTopicHash = (factoryId: string, title: string, payloadJson: string): string =>
  createHash("sha256")
    .update(`${factoryId.trim().toLowerCase()}::${topicTitle(title)}::${payloadJson.trim()}`)
    .digest("hex");

/** Whether a factory already has a run with this input hash (the idempotency check for generated runs). */
export const runExistsForInput = (db: ControlPlaneSqlite, factoryId: string, inputSha256: string): boolean =>
  db
    .select({ id: factoryRuns.id })
    .from(factoryRuns)
    .where(and(eq(factoryRuns.factory_id, factoryId), eq(factoryRuns.input_sha256, inputSha256)))
    .limit(1)
    .get() !== undefined;

interface QueuedRootRun {
  readonly id: string;
  readonly factoryId: string;
  readonly queueId: string;
  readonly armId: string;
  readonly title: string;
  readonly inputSha256: string;
  readonly priority: RunPriority;
  readonly manifestJson: string;
  readonly createdAt: string;
  /** Opt-in execution timeout in seconds (INV-DUR-010); absent for none. */
  readonly executionTimeoutSec?: number | undefined;
  /** What a worker must offer to be given it. Absent when any that has its workflow may take it up. */
  readonly requiredCapabilities?: ReadonlyArray<string> | undefined;
  /** The workspace that it belongs to. Absent or null when it belongs to none. */
  readonly workspaceId?: string | null | undefined;
}

/** current_stage of a run no worker has started: it is at no step yet. */
export const NEW_RUN_STAGE = "";

/**
 * Enqueue a top-level run (its own root, depth 0), pinned to its factory's current definition. The
 * caller has checked `factoryRefusal`.
 */
export const insertQueuedRootRun = (db: ControlPlaneSqlite, run: QueuedRootRun): void => {
  const manifestJson = pinRunManifest(db, run.factoryId, run.manifestJson);
  db.insert(factoryRuns)
    .values({
      id: run.id,
      factory_id: run.factoryId,
      queue_id: run.queueId,
      arm_id: run.armId,
      title: run.title,
      input_sha256: run.inputSha256,
      status: "queued",
      current_stage: NEW_RUN_STAGE,
      priority: run.priority,
      manifest_json: manifestJson,
      root_run_id: run.id,
      execution_timeout_sec: run.executionTimeoutSec,
      required_capabilities: run.requiredCapabilities && JSON.stringify(run.requiredCapabilities),
      workspace_id: run.workspaceId ?? null,
      created_at: run.createdAt,
      updated_at: run.createdAt,
    })
    .run();
};

/** What a benchmark case freezes from a run: its input, and the verdict and score it earned. */
export const findRunForBenchmark = (db: ControlPlaneSqlite, runId: string) =>
  db
    .select({
      id: factoryRuns.id,
      factory_id: factoryRuns.factory_id,
      arm_id: factoryRuns.arm_id,
      title: factoryRuns.title,
      manifest_json: sql.raw(RUN_MANIFEST_IN_LIST_SQL).mapWith(String),
      input_sha256: factoryRuns.input_sha256,
      human_verdict: factoryRuns.human_verdict,
      rubric_score: factoryRuns.rubric_score,
    })
    .from(factoryRuns)
    .where(eq(factoryRuns.id, runId))
    .get();

/** A run and its ancestors, at most 16 hops up, root first. */
export const runBreadcrumb = (db: ControlPlaneSqlite, runId: string): ReadonlyArray<RunBreadcrumbNode> =>
  Schema.decodeUnknownSync(Schema.Array(RunBreadcrumbNode))(
    db.all(sql`WITH RECURSIVE ancestors(id, factory_id, title, status, parent_run_id, parent_stage_id, depth, hop) AS (
        SELECT id, factory_id, title, status, parent_run_id, parent_stage_id, depth, 0
        FROM factory_runs WHERE id = ${runId}
        UNION ALL
        SELECT p.id, p.factory_id, p.title, p.status, p.parent_run_id, p.parent_stage_id, p.depth, a.hop + 1
        FROM factory_runs p
        JOIN ancestors a ON p.id = a.parent_run_id
        WHERE a.hop < 16
      )
      SELECT id, factory_id, title, status, parent_stage_id, depth
      FROM ancestors
      ORDER BY hop DESC`),
  );

/** The first 200 runs below a run, at most `maxHops` levels down, shallowest and oldest first. */
export const descendantRuns = (db: ControlPlaneSqlite, runId: string, maxHops: number): ReadonlyArray<DescendantRun> =>
  Schema.decodeUnknownSync(Schema.Array(DescendantRun))(
    db.all(sql`WITH RECURSIVE tree(id, hop) AS (
        SELECT id, 0 FROM factory_runs WHERE parent_run_id = ${runId}
        UNION ALL
        SELECT c.id, t.hop + 1
        FROM factory_runs c
        JOIN tree t ON c.parent_run_id = t.id
        WHERE t.hop < ${maxHops}
      )
      SELECT r.id, r.factory_id, r.title, r.status, r.current_stage, r.parent_run_id, r.parent_stage_id,
        r.root_run_id, r.depth, r.attempts, r.cost_millicents, r.rubric_score, r.created_at, r.updated_at
      FROM factory_runs r
      JOIN tree t ON r.id = t.id
      ORDER BY r.depth ASC, r.created_at ASC
      LIMIT 200`),
  );

/** How many runs name this run as their parent. */
export const countChildRuns = (db: ControlPlaneSqlite, runId: string): number =>
  db.$count(factoryRuns, eq(factoryRuns.parent_run_id, runId)).sync();

/** Suspend a running run for human review at `stageId`, releasing its lease so no worker holds it while it waits. It has got over what an earlier attempt failed with. */
export const holdRunForReview = (db: ControlPlaneSqlite, runId: string, stageId: string, at: string): RunTransitionResult =>
  transitionRun(db, {
    runId,
    from: ["running"],
    to: "waiting-human-review",
    kind: "hold",
    actor: "workflow",
    set: { ...CLEAR_RUN_LEASE, current_stage: stageId, last_error: null },
    at,
  });
