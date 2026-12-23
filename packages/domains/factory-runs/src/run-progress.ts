/**
 * How far a run has come beside its journal: where it was last sent back to, how many of its attempts
 * count against the retry limit, the step it is at and its latest score. Every function joins the
 * caller's transaction.
 */
import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, max, notExists, notLike, or, sql } from "drizzle-orm";
import { Option, Schema } from "effect";
import { filledIn, readRemarks } from "@domains/annotations";
import { annotations } from "@domains/annotations/schema";
import { type ControlPlaneSqlite, newId } from "@factorify/runtime";
import { type FailedTry, type Feedback, NOTE_MARK, triesUsed } from "@factorify/sdk/protocol";
import { ATTEMPT_ACTIVITY_KIND, decodeFailure } from "./run-attempts";
import { approvalGates, factoryEvents, runActivities, workflowJournal } from "./schema";

interface DecidedGate {
  readonly runId: string;
  readonly factoryId: string;
  readonly gateId: string;
  readonly decision: "approved" | "rewind";
  readonly by: string;
  readonly note: string;
  /** The step a rewind goes back to. */
  readonly toStage?: string;
  readonly at: string;
}

/** Record a gate that nobody was asked about: one that approved itself, or an operator's resume that sent the run back. */
export const recordDecidedGate = (db: ControlPlaneSqlite, gate: DecidedGate): void => {
  const { runId, factoryId, gateId, decision, note, toStage, by, at } = gate;
  const id = newId("apr");
  db.insert(approvalGates)
    .values({
      id,
      run_id: runId,
      factory_id: factoryId,
      gate_id: gateId,
      mode: "auto_approve",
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
        eq(workflowJournal.activity_name, approvalGates.rewind_to_stage),
        gt(workflowJournal.finished_at, approvalGates.resolved_at),
        sql`json_extract(${workflowJournal.result_json}, '$.ok') = 1`,
      ),
    );
  const last = db
    .select({ note: approvalGates.note, step: approvalGates.rewind_to_stage, tags_json: annotations.tags_json, data_json: annotations.data_json })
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
 * One that found no room at a provider, and cost nothing, does not count for a day (`noRoomSince`), but the pause before the next
 * grows with every one that was `made`.
 */
export const attemptsUsed = (
  db: ControlPlaneSqlite,
  runId: string,
  /** The time, and how the attempt under way has failed. */
  { at, ...underWay }: { readonly at: string } & Omit<FailedTry, "at">,
): { readonly used: number; readonly made: number; readonly noRoomSince?: number } => {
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
  const failed = db
    .select({ endedAt: runActivities.completed_at, failure: runActivities.failure_json })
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

/** Score a run after the fact, without touching its status or its blockers. */
export const rescoreRun = (db: ControlPlaneSqlite, run: { readonly runId: string; readonly score: number; readonly at: string }): void => {
  db.run(sql`UPDATE factory_runs SET rubric_score = ${run.score}, updated_at = ${run.at} WHERE id = ${run.runId}`);
};
