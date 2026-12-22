/**
 * How far a run has come beside its journal: where it was last sent back to, how many of its attempts
 * count against the retry limit, the step it is at and its latest score. Every function joins the
 * caller's transaction.
 */
import { randomUUID } from "node:crypto";
import { and, desc, eq, gt, gte, inArray, isNotNull, isNull, max, notLike, or, sql } from "drizzle-orm";
import { Schema } from "effect";
import type { ControlPlaneSqlite } from "@tx-agent-kit/runtime";
import { NOTE_MARK } from "@tx-agent-kit/sdk/protocol";
import { ATTEMPT_ACTIVITY_KIND } from "./run-attempts";
import { approvalGates, factoryEvents, runActivities, workflowJournal } from "./schema";

interface SentBack {
  readonly runId: string;
  readonly factoryId: string;
  readonly gateId: string;
  readonly note: string;
  readonly toStage: string;
  readonly by: string;
  readonly at: string;
}

/** Record that a run was sent back without a review, by an operator's resume. Joins the caller's transaction. */
export const recordSentBack = (db: ControlPlaneSqlite, sent: SentBack): void => {
  const { runId, factoryId, gateId, note, toStage, by, at } = sent;
  const id = `apr_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  db.insert(approvalGates)
    .values({
      id,
      run_id: runId,
      factory_id: factoryId,
      gate_id: gateId,
      mode: "auto_approve",
      status: "resolved",
      deferred_token: `deferred:${runId}:${gateId}:${id}`,
      decision: "rewind",
      reviewer: by,
      note,
      rewind_to_stage: toStage,
      created_at: at,
      resolved_at: at,
    })
    .run();
};

/**
 * Where a run was last sent back to, and what was asked for. A later approval does not hide it: other
 * branches may be approved while the step has yet to run again.
 */
export const lastSentBack = (db: ControlPlaneSqlite, runId: string): { readonly step: string; readonly note: string } | undefined => {
  const last = db
    .select({ note: approvalGates.note, step: approvalGates.rewind_to_stage })
    .from(approvalGates)
    .where(and(eq(approvalGates.run_id, runId), eq(approvalGates.status, "resolved"), eq(approvalGates.decision, "rewind")))
    .orderBy(desc(approvalGates.resolved_at), desc(sql`rowid`))
    .limit(1)
    .get();
  return last?.step ? { step: last.step, note: last.note ?? "" } : undefined;
};

/**
 * How many attempts count against the retry limit. A run gets the full number at each step, and again
 * when an operator resumes it. An attempt that ended at a wait or handed the run on is no failure, so
 * a run a reviewer sends back many times does not use up its retries.
 */
export const attemptsUsed = (db: ControlPlaneSqlite, runId: string): number => {
  const lastDone = db
    .select({ at: max(sql`COALESCE(${workflowJournal.finished_at}, ${workflowJournal.created_at})`.mapWith(String)) })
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
    .get()?.at;
  const lastReset = db
    .select({ at: max(factoryEvents.occurred_at) })
    .from(factoryEvents)
    .where(and(eq(factoryEvents.run_id, runId), eq(factoryEvents.event_type, "run_reset")))
    .get()?.at;
  return db
    .select({ id: runActivities.id })
    .from(runActivities)
    .where(
      and(
        eq(runActivities.run_id, runId),
        eq(runActivities.activity_kind, ATTEMPT_ACTIVITY_KIND),
        inArray(runActivities.status, ["running", "failed", "timed_out"]),
        // An attempt closes no earlier than the last thing it finished, so a tie counts.
        lastDone ? or(isNull(runActivities.completed_at), gte(runActivities.completed_at, lastDone)) : undefined,
        lastReset ? or(isNull(runActivities.completed_at), gt(runActivities.completed_at, lastReset)) : undefined,
      ),
    )
    .all().length;
};

const WorkflowRunRows = Schema.Array(
  Schema.Struct({
    factory_id: Schema.String,
    queue_id: Schema.String,
    arm_id: Schema.String,
    title: Schema.String,
    current_stage: Schema.String,
    attempts: Schema.Number,
    cost_millicents: Schema.Number,
    manifest_json: Schema.String,
    output_type: Schema.NullOr(Schema.String),
    approval_mode: Schema.NullOr(Schema.String),
    auto_approve_min_score: Schema.NullOr(Schema.Number),
    criteria_json: Schema.NullOr(Schema.String),
  }),
);
export type WorkflowRun = (typeof WorkflowRunRows.Type)[number];

/** A run with what its factory and rubric say about judging and publishing it. */
export const findWorkflowRun = (db: ControlPlaneSqlite, runId: string): WorkflowRun | undefined =>
  Schema.decodeUnknownSync(WorkflowRunRows)(
    db.all(sql`SELECT r.factory_id, r.queue_id, r.arm_id, r.title, r.current_stage, r.attempts, r.cost_millicents, r.manifest_json,
        f.output_type, f.approval_mode, f.auto_approve_min_score, rb.criteria_json
      FROM factory_runs r
      LEFT JOIN factories f ON f.id = r.factory_id
      LEFT JOIN rubrics rb ON rb.id = f.default_rubric_id
      WHERE r.id = ${runId}`),
  )[0];

/** Mark the step a run is now at. */
export const enterStage = (db: ControlPlaneSqlite, stage: { readonly runId: string; readonly stageId: string; readonly at: string }): void => {
  db.run(sql`UPDATE factory_runs SET current_stage = ${stage.stageId}, updated_at = ${stage.at} WHERE id = ${stage.runId}`);
};

/** Keep the latest verdict on a run's work; a null score says that nothing has judged it. */
export const recordRunScore = (
  db: ControlPlaneSqlite,
  verdict: { readonly runId: string; readonly score: number | null; readonly blockers: number; readonly at: string },
): void => {
  db.run(sql`UPDATE factory_runs SET rubric_score = ${verdict.score}, blocker_count = ${verdict.blockers}, updated_at = ${verdict.at} WHERE id = ${verdict.runId}`);
};

const ScoredRunRows = Schema.Array(Schema.Struct({ earned: Schema.NullOr(Schema.Number) }));

/**
 * Score a run after the fact, without touching its status. `reward` is what its arm earns with that
 * score, if the run passed. Gives by how much the arm's reward changes. Joins the caller's transaction.
 */
export const rescoreRun = (
  db: ControlPlaneSqlite,
  run: { readonly runId: string; readonly score: number; readonly reward: number; readonly at: string },
): number => {
  const [row] = Schema.decodeUnknownSync(ScoredRunRows)(
    db.all(sql`SELECT CASE WHEN status = 'passed' THEN arm_reward END AS earned FROM factory_runs WHERE id = ${run.runId}`),
  );
  const earned = row?.earned ?? null;
  db.run(sql`UPDATE factory_runs SET rubric_score = ${run.score}, arm_reward = ${earned === null ? sql`arm_reward` : run.reward}, updated_at = ${run.at}
    WHERE id = ${run.runId}`);
  return earned === null ? 0 : run.reward - earned;
};
