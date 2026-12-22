/**
 * A planned run's progress through its stages: each finished stage is one completed journal entry,
 * so a retry, a resume or another worker carries on after it instead of repeating it. Every
 * function joins the caller's transaction.
 */
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, like, max, notLike, or, sql } from "drizzle-orm";
import { Schema } from "effect";
import type { ControlPlaneSqlite } from "@tx-agent-kit/runtime";
import { NOTE_MARK } from "@tx-agent-kit/sdk/protocol";
import { ATTEMPT_ACTIVITY_KIND } from "./run-attempts";
import { runStageIds } from "./run-version-pin";
import { approvalGates, factoryEvents, runActivities, workflowJournal } from "./schema";

const stageKey = (runId: string, stageId: string): string => `stage:${runId}:${stageId}`;

/** Record a stage as finished with its result. A stage already finished keeps its first result (false). */
export const recordStageDone = (
  db: ControlPlaneSqlite,
  stage: { readonly runId: string; readonly stageId: string; readonly resultJson: string; readonly at: string },
): boolean =>
  Number(
    db
      .insert(workflowJournal)
      .values({
        id: `wfj_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
        run_id: stage.runId,
        activity_name: stage.stageId,
        idempotency_key: stageKey(stage.runId, stage.stageId),
        status: "completed",
        result_json: stage.resultJson,
        created_at: stage.at,
        updated_at: stage.at,
      })
      .onConflictDoNothing()
      .run().changes,
  ) > 0;

/** The stored results of a run's finished stages, oldest first. */
export const finishedStages = (
  db: ControlPlaneSqlite,
  runId: string,
): ReadonlyArray<{ readonly stageId: string; readonly resultJson: string }> =>
  db
    .select({ stageId: workflowJournal.activity_name, resultJson: workflowJournal.result_json, key: workflowJournal.idempotency_key })
    .from(workflowJournal)
    .where(and(eq(workflowJournal.run_id, runId), eq(workflowJournal.status, "completed")))
    .orderBy(asc(workflowJournal.created_at), asc(sql`rowid`))
    .all()
    .flatMap(({ stageId, resultJson, key }) => (key === stageKey(runId, stageId) && resultJson !== null ? [{ stageId, resultJson }] : []));

/** What a stage produced before a rewind or resume last forgot it. */
export const forgottenResult = (db: ControlPlaneSqlite, runId: string, stageId: string): string | undefined =>
  db
    .select({ resultJson: workflowJournal.result_json })
    .from(workflowJournal)
    .where(
      and(
        eq(workflowJournal.run_id, runId),
        eq(workflowJournal.activity_name, stageId),
        eq(workflowJournal.status, "invalidated"),
        like(workflowJournal.idempotency_key, "stage:%"),
      ),
    )
    .orderBy(desc(workflowJournal.updated_at), desc(sql`rowid`))
    .limit(1)
    .get()?.resultJson ?? undefined;

/** The last decision on the run, when a reviewer sent it back: where to, and what they asked for. */
export const lastRewind = (
  db: ControlPlaneSqlite,
  runId: string,
): { readonly toStage: string | undefined; readonly note: string } | undefined => {
  const last = db
    .select({ decision: approvalGates.decision, note: approvalGates.note, toStage: approvalGates.rewind_to_stage })
    .from(approvalGates)
    .where(and(eq(approvalGates.run_id, runId), eq(approvalGates.status, "resolved")))
    .orderBy(desc(approvalGates.resolved_at), desc(sql`rowid`))
    .limit(1)
    .get();
  return last?.decision === "rewind" ? { toStage: last.toStage ?? undefined, note: last.note ?? "" } : undefined;
};

const CHECK_REVIEWER = "system:check";

interface SentBack {
  readonly runId: string;
  readonly factoryId: string;
  readonly gateId: string;
  readonly note: string;
  readonly toStage: string;
  readonly by: string;
  readonly at: string;
}

/** Record that a run was sent back without a review: by a check, or by an operator's resume. Joins the caller's transaction. */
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

/** Record that a check turned the run's work down and sent it back. Joins the caller's transaction. */
export const recordRework = (db: ControlPlaneSqlite, rework: Omit<SentBack, "by">): void =>
  recordSentBack(db, { ...rework, by: CHECK_REVIEWER });

/**
 * Where a typed workflow was last sent back to, and what was asked for. Unlike `lastRewind` a later
 * approval does not hide it: other branches may be approved while the step has yet to run again.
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

/** How many times a check has sent the run back since a person last did: a person's rewind gives it a fresh start. */
export const reworksUsed = (db: ControlPlaneSqlite, runId: string, gateId: string): number => {
  const rewinds = db
    .select({ gateId: approvalGates.gate_id, reviewer: approvalGates.reviewer })
    .from(approvalGates)
    .where(and(eq(approvalGates.run_id, runId), eq(approvalGates.decision, "rewind"), eq(approvalGates.status, "resolved")))
    .orderBy(desc(approvalGates.resolved_at), desc(sql`rowid`))
    .all();
  const byPerson = rewinds.findIndex(({ reviewer }) => reviewer !== CHECK_REVIEWER);
  return (byPerson < 0 ? rewinds : rewinds.slice(0, byPerson)).filter((rewind) => rewind.gateId === gateId).length;
};

/**
 * How many attempts count against the retry limit. For most runs that is every attempt. A planned
 * run gets the full number at each stage, and an attempt that ended at a review or handed the run on
 * is no failure, so a run a reviewer sends back many times does not use up its retries. A typed
 * workflow gets it at each step, and again when an operator resumes it.
 */
export const attemptsUsed = (
  db: ControlPlaneSqlite,
  run: { readonly id: string; readonly attempts: number; readonly planned: boolean },
): number => {
  if (!run.planned) return run.attempts;
  const lastDone = db
    .select({ at: max(sql`COALESCE(${workflowJournal.finished_at}, ${workflowJournal.created_at})`.mapWith(String)) })
    .from(workflowJournal)
    .where(
      and(
        eq(workflowJournal.run_id, run.id),
        or(
          and(eq(workflowJournal.status, "completed"), like(workflowJournal.idempotency_key, "stage:%")),
          // What a step only noted is no progress: a job that is paid for and fails must use up its tries.
          and(
            inArray(workflowJournal.kind, ["step", "eval"]),
            isNotNull(workflowJournal.finished_seq),
            notLike(workflowJournal.activity_name, `%${NOTE_MARK}%`),
          ),
        ),
      ),
    )
    .get()?.at;
  const lastReset = db
    .select({ at: max(factoryEvents.occurred_at) })
    .from(factoryEvents)
    .where(and(eq(factoryEvents.run_id, run.id), eq(factoryEvents.event_type, "run_reset")))
    .get()?.at;
  return db
    .select({ id: runActivities.id })
    .from(runActivities)
    .where(
      and(
        eq(runActivities.run_id, run.id),
        eq(runActivities.activity_kind, ATTEMPT_ACTIVITY_KIND),
        inArray(runActivities.status, ["running", "failed", "timed_out"]),
        // An attempt closes no earlier than the last thing it finished, so a tie counts.
        lastDone ? or(isNull(runActivities.completed_at), gte(runActivities.completed_at, lastDone)) : undefined,
        lastReset ? or(isNull(runActivities.completed_at), gt(runActivities.completed_at, lastReset)) : undefined,
      ),
    )
    .all().length;
};

const RunRows = Schema.Array(Schema.Struct({ factory_id: Schema.String, manifest_json: Schema.String }));

/** The stages either side of one stage of a run, in its pinned order. */
export const neighbourStages = (
  db: ControlPlaneSqlite,
  runId: string,
  stageId: string,
): { readonly manifestJson: string; readonly previous: string | undefined; readonly next: string | undefined } | undefined => {
  const [run] = Schema.decodeUnknownSync(RunRows)(db.all(sql`SELECT factory_id, manifest_json FROM factory_runs WHERE id = ${runId}`));
  const stages = run && runStageIds(db, run);
  const index = stages ? stages.indexOf(stageId) : -1;
  return run && stages && index >= 0 ? { manifestJson: run.manifest_json, previous: stages[index - 1], next: stages[index + 1] } : undefined;
};

const PlannedRunRows = Schema.Array(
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
export type PlannedRun = (typeof PlannedRunRows.Type)[number];

/** A run with what its factory and rubric say about judging and publishing it. */
export const findPlannedRun = (db: ControlPlaneSqlite, runId: string): PlannedRun | undefined =>
  Schema.decodeUnknownSync(PlannedRunRows)(
    db.all(sql`SELECT r.factory_id, r.queue_id, r.arm_id, r.title, r.current_stage, r.attempts, r.cost_millicents, r.manifest_json,
        f.output_type, f.approval_mode, f.auto_approve_min_score, rb.criteria_json
      FROM factory_runs r
      LEFT JOIN factories f ON f.id = r.factory_id
      LEFT JOIN rubrics rb ON rb.id = f.default_rubric_id
      WHERE r.id = ${runId}`),
  )[0];

/** Mark the stage a run is now at. */
export const enterStage = (db: ControlPlaneSqlite, stage: { readonly runId: string; readonly stageId: string; readonly at: string }): void => {
  db.run(sql`UPDATE factory_runs SET current_stage = ${stage.stageId}, updated_at = ${stage.at} WHERE id = ${stage.runId}`);
};

/** Keep the latest verdict on a run's work. */
export const recordRunScore = (
  db: ControlPlaneSqlite,
  verdict: { readonly runId: string; readonly score: number; readonly blockers: number; readonly at: string },
): void => {
  db.run(sql`UPDATE factory_runs SET rubric_score = ${verdict.score}, blocker_count = ${verdict.blockers}, updated_at = ${verdict.at} WHERE id = ${verdict.runId}`);
};
