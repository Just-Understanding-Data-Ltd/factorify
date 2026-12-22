/**
 * Control-plane factory_runs operations that run creation (schedules, webhooks, arm selection) and
 * the run hierarchy need. They take the caller's Drizzle handle, so they join its transaction.
 *
 * The control-plane factory_runs table has no Drizzle definition yet: its name collides with the
 * edge factory_runs scaffold in ./schema.ts, which has a different shape (see
 * docs/design/control-plane-on-drizzle.md, step 3). Until then these statements are parameterised
 * Drizzle `sql` and every row is decoded with a schema. Callers keep these signatures when the
 * bodies move to the converged table.
 */
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { Schema } from "effect";
import type { ControlPlaneSqlite } from "@tx-agent-kit/runtime";
import {
  CLEAR_RUN_LEASE,
  OPEN_RUN_STATUSES,
  transitionRun,
  type RunTransition,
  type RunTransitionResult,
} from "./run-state-machine";
import { pinRunManifest } from "./run-version-pin";

const IdRows = Schema.Array(Schema.Struct({ id: Schema.String }));
const ArmCountRows = Schema.Array(Schema.Struct({ arm_id: Schema.String, n: Schema.Number }));

/**
 * Every open run a schedule created (any status that is not terminal, sleeping and paused
 * included): a batch is in flight until all its runs finish.
 */
export const activeScheduleRunIds = (db: ControlPlaneSqlite, scheduleId: string): ReadonlyArray<string> =>
  Schema.decodeUnknownSync(IdRows)(
    db.all(sql`SELECT id FROM factory_runs
      WHERE id LIKE 'run_sched_%' AND json_extract(manifest_json, '$.scheduleId') = ${scheduleId}
        AND status IN (${sql.join(
          OPEN_RUN_STATUSES.map((status) => sql`${status}`),
          sql`, `,
        )})`),
  ).map((row) => row.id);

/** The input hash of a proposed topic: the same topic in another case or spacing is the same topic. */
export const computeTopicHash = (factoryId: string, title: string, payloadJson: string): string =>
  createHash("sha256")
    .update(`${factoryId.trim().toLowerCase()}::${title.trim().toLowerCase()}::${payloadJson.trim()}`)
    .digest("hex");

/** Whether a run with this input hash already exists (the idempotency check for generated runs). */
export const runExistsForInput = (db: ControlPlaneSqlite, inputSha256: string): boolean =>
  Schema.decodeUnknownSync(IdRows)(db.all(sql`SELECT id FROM factory_runs WHERE input_sha256 = ${inputSha256} LIMIT 1`))
    .length > 0;

/** Runs handed out but not finished, per arm of a factory: they count toward each arm's share. */
export const inFlightRunsByArm = (db: ControlPlaneSqlite, factoryId: string): ReadonlyMap<string, number> =>
  new Map(
    Schema.decodeUnknownSync(ArmCountRows)(
      db.all(sql`SELECT arm_id, COUNT(*) AS n FROM factory_runs
        WHERE factory_id = ${factoryId} AND status IN (${sql.join(
          OPEN_RUN_STATUSES.map((status) => sql`${status}`),
          sql`, `,
        )})
        GROUP BY arm_id`),
    ).map((row) => [row.arm_id, row.n] as const),
  );

export interface QueuedRootRun {
  readonly id: string;
  readonly factoryId: string;
  readonly queueId: string;
  readonly armId: string;
  readonly title: string;
  readonly inputSha256: string;
  readonly priority: "high" | "normal" | "low";
  readonly manifestJson: string;
  readonly createdAt: string;
  /** Opt-in execution timeout in seconds (INV-DUR-010); absent for none. */
  readonly executionTimeoutSec?: number | undefined;
}

/**
 * current_stage of a run no worker has started. It names no stage of any factory, so a claim asks
 * for the capabilities of every stage the run may reach (INV-DISPATCH-006).
 */
export const NEW_RUN_STAGE = "queued";

/** Enqueue a top-level run (its own root, depth 0), pinned to its factory's current definition. */
export const insertQueuedRootRun = (db: ControlPlaneSqlite, run: QueuedRootRun): void => {
  const manifestJson = pinRunManifest(db, run.factoryId, run.manifestJson);
  db.run(sql`INSERT INTO factory_runs
    (id, factory_id, queue_id, arm_id, title, input_sha256, status, current_stage, priority,
     manifest_json, cost_millicents, attempts, parent_run_id, parent_stage_id, root_run_id, depth,
     execution_timeout_sec, created_at, updated_at)
    VALUES (${run.id}, ${run.factoryId}, ${run.queueId}, ${run.armId}, ${run.title}, ${run.inputSha256},
      'queued', ${NEW_RUN_STAGE}, ${run.priority}, ${manifestJson}, 0, 0, NULL, NULL, ${run.id}, 0,
      ${run.executionTimeoutSec ?? null}, ${run.createdAt}, ${run.createdAt})`);
};

const BenchmarkSourceRun = Schema.Struct({
  id: Schema.String,
  factory_id: Schema.String,
  arm_id: Schema.String,
  title: Schema.String,
  manifest_json: Schema.String,
  input_sha256: Schema.String,
  human_verdict: Schema.NullOr(Schema.String),
  rubric_score: Schema.NullOr(Schema.Number),
});
export type BenchmarkSourceRun = typeof BenchmarkSourceRun.Type;

/** What a benchmark case freezes from a run: its input, and the verdict and score it earned. */
export const findRunForBenchmark = (db: ControlPlaneSqlite, runId: string): BenchmarkSourceRun | undefined =>
  Schema.decodeUnknownSync(Schema.Array(BenchmarkSourceRun))(
    db.all(sql`SELECT id, factory_id, arm_id, title, manifest_json, input_sha256, human_verdict, rubric_score
      FROM factory_runs WHERE id = ${runId}`),
  )[0];

const RunBreadcrumbNode = Schema.Struct({
  id: Schema.String,
  factory_id: Schema.String,
  title: Schema.String,
  status: Schema.String,
  parent_stage_id: Schema.NullOr(Schema.String),
  depth: Schema.Number,
});
export type RunBreadcrumbNode = typeof RunBreadcrumbNode.Type;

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

const DescendantRun = Schema.Struct({
  id: Schema.String,
  factory_id: Schema.String,
  title: Schema.String,
  status: Schema.String,
  current_stage: Schema.String,
  parent_run_id: Schema.NullOr(Schema.String),
  parent_stage_id: Schema.NullOr(Schema.String),
  root_run_id: Schema.NullOr(Schema.String),
  depth: Schema.Number,
  attempts: Schema.Number,
  cost_millicents: Schema.Number,
  rubric_score: Schema.NullOr(Schema.Number),
  created_at: Schema.String,
  updated_at: Schema.String,
});
export type DescendantRun = typeof DescendantRun.Type;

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

const CountRows = Schema.Array(Schema.Struct({ cnt: Schema.Number }));

/** How many runs name this run as their parent. */
export const countChildRuns = (db: ControlPlaneSqlite, runId: string): number =>
  Schema.decodeUnknownSync(CountRows)(db.all(sql`SELECT COUNT(*) AS cnt FROM factory_runs WHERE parent_run_id = ${runId}`))[0]
    ?.cnt ?? 0;

/** The rubric pass mark when a run's factory names no rubric: the rubrics table's default. */
export const DEFAULT_RUBRIC_PASS_THRESHOLD = 85;

/**
 * SQL for the pass mark of the factory_runs row in scope: its factory's default rubric
 * pass_threshold. The one rule for "did the AI pass this run", shared by approvals and the review
 * queue's disagreement filter.
 */
export const RUN_PASS_THRESHOLD_SQL = `COALESCE((SELECT rb.pass_threshold FROM factories f JOIN rubrics rb ON rb.id = f.default_rubric_id WHERE f.id = factory_runs.factory_id), ${DEFAULT_RUBRIC_PASS_THRESHOLD})`;

const PassMarkRows = Schema.Array(Schema.Struct({ pass_threshold: Schema.Number }));

/** A factory's pass mark: the rule of RUN_PASS_THRESHOLD_SQL, for a caller that has no run. */
export const factoryPassMark = (db: ControlPlaneSqlite, factoryId: string): number =>
  Schema.decodeUnknownSync(PassMarkRows)(
    db.all(sql`SELECT rb.pass_threshold FROM factories f JOIN rubrics rb ON rb.id = f.default_rubric_id WHERE f.id = ${factoryId}`),
  )[0]?.pass_threshold ?? DEFAULT_RUBRIC_PASS_THRESHOLD;

/**
 * SQL for "a gate of the factory_runs row in scope waits for a reviewer". The human-approval
 * bucket of the run list and the queue overview both count it.
 */
export const RUN_HAS_PENDING_APPROVAL_SQL =
  "EXISTS (SELECT 1 FROM approval_gates ag WHERE ag.run_id = factory_runs.id AND ag.status = 'pending')";

const StatusRows = Schema.Array(Schema.Struct({ status: Schema.String }));

/** A run's status, or null when the run does not exist. */
export const runStatus = (db: ControlPlaneSqlite, runId: string): string | null =>
  Schema.decodeUnknownSync(StatusRows)(db.all(sql`SELECT status FROM factory_runs WHERE id = ${runId}`))[0]?.status ??
  null;

const AiPassedRows = Schema.Array(Schema.Struct({ ai_passed: Schema.NullOr(Schema.Number) }));

/**
 * The AI's verdict on a run: 1 when its rubric score reaches its rubric's pass mark, 0 when it
 * does not, null when the run has no score or does not exist.
 */
export const runAiPassed = (db: ControlPlaneSqlite, runId: string): number | null =>
  Schema.decodeUnknownSync(AiPassedRows)(
    db.all(sql`SELECT rubric_score >= ${sql.raw(RUN_PASS_THRESHOLD_SQL)} AS ai_passed FROM factory_runs WHERE id = ${runId}`),
  )[0]?.ai_passed ?? null;

/**
 * Move a run held for review on after a reviewer's verdict, releasing its lease. `currentStage`
 * rewinds it to that stage; null keeps its stage. `sideWrites` commit with the move (a rewind's
 * forgotten stage results). A run no longer held changes nothing.
 */
export const settleRunVerdict = (
  db: ControlPlaneSqlite,
  run: {
    readonly id: string;
    readonly status: "passed" | "rejected" | "queued";
    readonly humanVerdict: string;
    readonly currentStage: string | null;
    readonly reviewer: string;
  },
  at: string,
  sideWrites?: RunTransition["sideWrites"],
): RunTransitionResult =>
  transitionRun(db, {
    runId: run.id,
    from: ["waiting-human-review"],
    to: run.status,
    kind: "approval",
    actor: run.reviewer,
    set: {
      ...CLEAR_RUN_LEASE,
      human_verdict: run.humanVerdict,
      ...(run.currentStage !== null ? { current_stage: run.currentStage } : {}),
    },
    at,
    sideWrites,
  });

/** Pass a running run whose gate approved itself. */
export const markRunPassed = (db: ControlPlaneSqlite, runId: string, at: string): RunTransitionResult =>
  transitionRun(db, { runId, from: ["running"], to: "passed", kind: "approval", actor: "system:auto_approve", at });

/** Suspend a running run for human review at `stageId`, releasing its lease so no worker holds it while it waits. */
export const holdRunForReview = (db: ControlPlaneSqlite, runId: string, stageId: string, at: string): RunTransitionResult =>
  transitionRun(db, {
    runId,
    from: ["running"],
    to: "waiting-human-review",
    kind: "hold",
    actor: "workflow",
    set: { ...CLEAR_RUN_LEASE, current_stage: stageId },
    at,
  });

/** Re-queue a paused or review-held run. Refused (ok false) when the run is in no such state. */
export const wakeHeldRun = (db: ControlPlaneSqlite, runId: string, at: string): RunTransitionResult =>
  transitionRun(db, {
    runId,
    from: ["paused", "waiting-human-review"],
    to: "queued",
    kind: "wake",
    actor: "workflow",
    set: CLEAR_RUN_LEASE,
    at,
  });

/** Re-queue a sleeping run whose durable clock is due. Refused (ok false) when the run is not sleeping. */
export const wakeSleepingRun = (db: ControlPlaneSqlite, runId: string, at: string): RunTransitionResult =>
  transitionRun(db, {
    runId,
    from: ["sleeping"],
    to: "queued",
    kind: "wake",
    actor: "clock",
    set: CLEAR_RUN_LEASE,
    at,
  });
