/**
 * How far a run has come beside its journal: where it was last sent back to, how many of its attempts
 * count against the retry limit, the step it is at and its latest score. Every function joins the
 * caller's transaction.
 */
import { and, asc, desc, eq, gt, gte, inArray, isNotNull, max, notExists, notLike, sql } from "drizzle-orm";
import { Option, Schema } from "effect";
import { filledIn, readRemarks } from "@domains/annotations";
import { annotations } from "@domains/annotations/schema";
import { type ControlPlaneSqlite, newId } from "@factorify/runtime";
import type { ApprovalMode } from "@factorify/sdk/factory-settings";
import { type FailedTry, type Feedback, NOTE_MARK, triesUsed } from "@factorify/sdk/protocol";
import { RUN_PASS_THRESHOLD_SQL } from "./control-plane-runs";
import { eventTypeInRun } from "./factory-event-log";
import { ATTEMPT_ACTIVITY_KIND, decodeFailure } from "./run-attempts";
import { isTryOf } from "./run-entries";
import { approvalGates, factoryEvents, factoryRuns, runActivities, workflowJournal } from "./schema";

interface DecidedGate {
  readonly runId: string;
  readonly factoryId: string;
  readonly gateId: string;
  readonly decision: "approved" | "rewind";
  readonly by: string;
  readonly note: string;
  /** The step a rewind goes back to. */
  readonly toStage?: string;
  /** What let it through. The factory's rule by default. */
  readonly mode?: ApprovalMode;
  readonly at: string;
}

/** Record a gate that nobody was asked about: one that approved itself, or an operator's resume that sent the run back. */
export const recordDecidedGate = (db: ControlPlaneSqlite, gate: DecidedGate): void => {
  const { runId, factoryId, gateId, decision, note, toStage, mode = "auto_approve", by, at } = gate;
  const id = newId("apr");
  db.insert(approvalGates)
    .values({
      id,
      run_id: runId,
      factory_id: factoryId,
      gate_id: gateId,
      mode,
      status: "resolved",
      deferred_token: `deferred:${runId}:${gateId}:${id}`,
      decision,
      reviewer: by,
      note,
      rewind_to_stage: toStage,
      created_at: at,
      resolved_at: at,
    })
    .run();
};

/**
 * Where a run was last sent back to, and what was asked for, or when it was last sent back to `step`.
 * It is over once that step has finished well, which nothing else hides: other branches may be approved,
 * or sent back too, while the step has yet to run again.
 */
export const lastSentBack = (db: ControlPlaneSqlite, runId: string, step?: string): Omit<Feedback, "previous"> | undefined => {
  const finishedWell = db
    .select({ id: workflowJournal.id })
    .from(workflowJournal)
    .where(
      and(
        eq(workflowJournal.run_id, approvalGates.run_id),
        isTryOf(approvalGates.rewind_to_stage),
        gt(workflowJournal.finished_at, approvalGates.resolved_at),
        sql`json_extract(${workflowJournal.result_json}, '$.ok') = 1`,
      ),
    );
  const last = db
    .select({
      note: approvalGates.note,
      step: approvalGates.rewind_to_stage,
      tags_json: annotations.tags_json,
      data_json: annotations.data_json,
      attachments_json: annotations.attachments_json,
    })
    .from(approvalGates)
    // An operator's resume goes back to a step without an annotation.
    .leftJoin(annotations, eq(annotations.id, approvalGates.annotation_id))
    .where(
      and(
        eq(approvalGates.run_id, runId),
        eq(approvalGates.status, "resolved"),
        eq(approvalGates.decision, "rewind"),
        step === undefined ? undefined : eq(approvalGates.rewind_to_stage, step),
        notExists(finishedWell),
      ),
    )
    .orderBy(desc(approvalGates.resolved_at), desc(sql`${approvalGates}.rowid`))
    .limit(1)
    .get();
  return last?.step ? { step: last.step, note: last.note ?? "", ...filledIn(readRemarks(last)) } : undefined;
};

/**
 * How many attempts count against the retry limit, the one under way included. A run gets the full number at each
 * step, and again when an operator resumes it. An attempt that ended at a wait, handed the run on or was released by
 * a worker that stopped is no failure, so a run a reviewer sends back many times does not use up its retries.
 * One that found no room at a provider, and cost nothing, does not count for a day (`noRoomSince`), but the pause
 * before the next grows with every one that was `made`. Which attempts are looked at is told by their numbers and not
 * by times, as the clock may have been put back meanwhile.
 */
export const attemptsUsed = (
  db: ControlPlaneSqlite,
  runId: string,
  /** The time, and how the attempt under way has failed. */
  { at, ...underWay }: { readonly at: string } & Omit<FailedTry, "at">,
): { readonly used: number; readonly made: number; readonly noRoomSince?: number } => {
  const lastDone = db
    .select({ attempt: max(workflowJournal.attempt) })
    .from(workflowJournal)
    .where(
      and(
        eq(workflowJournal.run_id, runId),
        inArray(workflowJournal.kind, ["step", "eval"]),
        isNotNull(workflowJournal.finished_seq),
        // What a step only noted is no progress: a job that is paid for and fails must use up its tries.
        notLike(workflowJournal.activity_name, `%${NOTE_MARK}%`),
      ),
    )
    .get()?.attempt;
  const lastReset = db
    .select({ attempt: sql`MAX(json_extract(${factoryEvents.payload_json}, '$.attempt'))`.mapWith(Number) })
    .from(factoryEvents)
    .where(and(eq(factoryEvents.run_id, runId), eq(eventTypeInRun, "run_reset")))
    .get()?.attempt;
  const failed = db
    .select({ endedAt: runActivities.completed_at, failure: runActivities.failure_json })
    .from(runActivities)
    .where(
      and(
        eq(runActivities.run_id, runId),
        eq(runActivities.activity_kind, ATTEMPT_ACTIVITY_KIND),
        inArray(runActivities.status, ["running", "failed", "timed_out"]),
        // The one that finished a step may have failed after that.
        gte(runActivities.attempt, lastDone ?? 0),
        gt(runActivities.attempt, lastReset ?? 0),
      ),
    )
    .orderBy(asc(runActivities.attempt))
    .all()
    .map(({ endedAt, failure }): FailedTry => {
      if (endedAt === null) return { at: Date.parse(at), ...underWay };
      const { errorSignature, paid } = Option.getOrUndefined(decodeFailure(failure)) ?? {};
      return { at: Date.parse(endedAt), signature: errorSignature, paid };
    });
  return { ...triesUsed(failed, Date.parse(at)), made: failed.length };
};

const WorkflowRunRows = Schema.Array(
  Schema.Struct({
    factory_id: Schema.String,
    queue_id: Schema.String,
    arm_id: Schema.String,
    counted_arm_id: Schema.NullOr(Schema.String),
    workspace_id: Schema.NullOr(Schema.String),
    root_run_id: Schema.NullOr(Schema.String),
    title: Schema.String,
    current_stage: Schema.String,
    attempts: Schema.Number,
    cost_millicents: Schema.Number,
    manifest_json: Schema.String,
    output_type: Schema.NullOr(Schema.String),
    approval_mode: Schema.NullOr(Schema.String),
    auto_approve_min_score: Schema.NullOr(Schema.Number),
    pass_threshold: Schema.Number,
    criteria_json: Schema.NullOr(Schema.String),
  }),
);
export type WorkflowRun = (typeof WorkflowRunRows.Type)[number];

/**
 * A run with what is said about judging and publishing it: the rubric it was created with, or its factory's for a run
 * from before runs kept their own, and the factory's rule for reviews as it stands.
 */
export const findWorkflowRun = (db: ControlPlaneSqlite, runId: string): WorkflowRun | undefined =>
  Schema.decodeUnknownSync(WorkflowRunRows)(
    db.all(sql`SELECT factory_id, queue_id, arm_id, counted_arm_id, workspace_id, root_run_id, title, current_stage, attempts, cost_millicents, manifest_json,
        f.output_type, COALESCE(f.chosen_approval_mode, f.approval_mode) AS approval_mode,
        IIF(f.chosen_approval_mode IS NULL, f.auto_approve_min_score, f.chosen_auto_approve_min_score) AS auto_approve_min_score,
        ${sql.raw(RUN_PASS_THRESHOLD_SQL)} AS pass_threshold,
        CASE WHEN NOT json_valid(manifest_json) OR json_type(manifest_json, '$.rubric') IS NULL THEN rb.criteria_json ELSE json_extract(manifest_json, '$.rubric.criteriaJson') END AS criteria_json
      FROM factory_runs
      LEFT JOIN factories f ON f.id = factory_id
      LEFT JOIN rubrics rb ON rb.id = f.default_rubric_id
      WHERE factory_runs.id = ${runId}`),
  )[0];

/** Mark the step a run is now at. */
export const enterStage = (db: ControlPlaneSqlite, stage: { readonly runId: string; readonly stageId: string; readonly at: string }): void => {
  db.update(factoryRuns).set({ current_stage: stage.stageId, updated_at: stage.at }).where(eq(factoryRuns.id, stage.runId)).run();
};

/** Keep the latest verdict on a run's work; a null score says that nothing has judged it. */
export const recordRunScore = (
  db: ControlPlaneSqlite,
  verdict: { readonly runId: string; readonly score: number | null; readonly blockers: number; readonly at: string },
): void => {
  const { runId, score, blockers, at } = verdict;
  db.update(factoryRuns).set({ rubric_score: score, blocker_count: blockers, updated_at: at }).where(eq(factoryRuns.id, runId)).run();
};

/** Score a run after the fact, without touching its status or its blockers. */
export const rescoreRun = (db: ControlPlaneSqlite, run: { readonly runId: string; readonly score: number; readonly at: string }): void => {
  db.update(factoryRuns).set({ rubric_score: run.score, updated_at: run.at }).where(eq(factoryRuns.id, run.runId)).run();
};
