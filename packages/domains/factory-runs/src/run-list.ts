/** Runs as the pages show them: one run, the filtered list, and the counts behind the dashboard. */
import { and, asc, avg, count, desc, eq, getColumns, gte, inArray, isNotNull, isNull, lt, max, min, ne, not, notLike, or, type SQL, sql } from "drizzle-orm";
import { type Effect, Record, Schema, Struct } from "effect";
import { PROPOSAL_FACTORY_ID } from "@factorify/optimizer/proposal";
import { attempt, type ControlPlaneError, type ControlPlaneSqlite } from "@factorify/runtime";
import { NOTE_MARK } from "@factorify/sdk/protocol";
import { RUN_AI_PASSED_SQL, RUN_HAS_PENDING_APPROVAL_SQL, RUN_MANIFEST_IN_LIST_SQL, RUN_PASS_THRESHOLD_SQL } from "./control-plane-runs";
import { ATTEMPT_ACTIVITY_KIND } from "./run-attempts";
import type { RunOutcomes } from "./run-outcomes";
import { CLOSING_EVENTS, type TerminalRunStatus } from "./run-status";
import { factoryPassMark } from "./run-version-pin";
import { factoryEvents, factoryRuns, runActivities, workflowJournal } from "./schema";

export type FactoryRunRow = typeof factoryRuns.$inferSelect;

/** A run, how many runs it started and how far it has come. */
type ListedRun = FactoryRunRow & {
  readonly child_count: number;
  /** When a worker first took it up; null when none has, or its history was cleaned up. */
  readonly started_at: string | null;
  /** How long workers have had it, in the attempts that are over: its waits are left out. Null as `started_at` is, and during the first attempt. */
  readonly worked_ms: number | null;
  /** Since when a worker has it now. */
  readonly working_since: string | null;
  /** The steps it has begun, less those that were taken back. */
  readonly step_count: number;
  /** The steps that the last run of its factory took that passed; null when none has, or nobody knows any more. */
  readonly usual_step_count: number | null;
};

export const findRunRow = (db: ControlPlaneSqlite, id: string): FactoryRunRow | undefined =>
  db.select().from(factoryRuns).where(eq(factoryRuns.id, id)).get();

/** The factories and rubrics domains depend on this one, so what reads their tables stays SQL text. */
const passMark = sql.raw(RUN_PASS_THRESHOLD_SQL).mapWith(Number);
const JUDGE_PASSED = sql.raw(RUN_AI_PASSED_SQL);

/** A run with its pass mark, so a reader can tell whether its score passes. */
export const findRun = (db: ControlPlaneSqlite, id: string): (FactoryRunRow & { readonly pass_threshold: number }) | undefined =>
  db.select({ ...getColumns(factoryRuns), pass_threshold: passMark }).from(factoryRuns).where(eq(factoryRuns.id, id)).get();

/** A run that passed, and of which no person has said whether it is any good. One that was sent back has been made again since. */
export const PASSED_UNJUDGED: SQL = sql`(${eq(factoryRuns.status, "passed")} AND COALESCE(${factoryRuns.human_verdict}, 'rewind') = 'rewind')`;

/** The review queue's buckets, each as the condition its list filters by and its count counts. */
const BUCKETS = {
  /** Waits for a person. */
  "human-approval": or(eq(factoryRuns.status, "waiting-human-review"), sql.raw(RUN_HAS_PENDING_APPROVAL_SQL)),
  unjudged: PASSED_UNJUDGED,
  "in-flight": eq(factoryRuns.status, "running"),
  queued: inArray(factoryRuns.status, ["queued", "sleeping"]),
  /** Paused, or ended without passing. */
  paused: inArray(factoryRuns.status, ["paused", "failed", "rejected", "cancelled", "terminated", "timed_out"]),
  passed: eq(factoryRuns.status, "passed"),
};

export const RUN_BUCKETS = ["all", ...Struct.keys(BUCKETS)] as const;
export type RunBucket = (typeof RUN_BUCKETS)[number];
export const isRunBucket = Schema.is(Schema.Literals(RUN_BUCKETS));

export interface RunListFilter {
  readonly factoryId?: string | undefined;
  readonly status?: string | undefined;
  readonly bucket?: RunBucket | undefined;
  readonly stage?: string | undefined;
  readonly parentRunId?: string | undefined;
  readonly rootsOnly?: boolean | undefined;
  readonly unannotatedOnly?: boolean | undefined;
  /** Runs whose reviewer and whose judge say the opposite of each other. */
  readonly onlyDisagreements?: boolean | undefined;
  /** Text that is part of the title, the id or the step. */
  readonly search?: string | undefined;
}

/** The text is looked for as it stands: `%` and `_` in it are no wildcards. */
const matches = (search: string): SQL | undefined => {
  const pattern = `%${search.replace(/[\\%_]/g, "\\$&")}%`;
  return or(...[factoryRuns.title, factoryRuns.id, factoryRuns.current_stage].map((column) => sql`${column} LIKE ${pattern} ESCAPE '\\'`));
};

const countIf = (condition: SQL | undefined): SQL<number> => sql`COUNT(*) FILTER (WHERE ${condition})`.mapWith(Number);

/** Proposals are runs that nobody reviews, and they say nothing of how the others do. */
const notAProposal = ne(factoryRuns.factory_id, PROPOSAL_FACTORY_ID);

/** The id of the run that is listed. It is text: in a select list Drizzle prints a column without its table, and would name another's. */
const LISTED = sql`factory_runs.id`;

/** How many steps a run has begun, waits and reviews among them. What a step only noted down is none. */
const stepsOf = (runId: SQL): SQL =>
  sql`(SELECT COUNT(*) FROM ${workflowJournal} WHERE ${workflowJournal.run_id} = ${runId} AND ${isNotNull(workflowJournal.kind)} AND ${ne(workflowJournal.status, "invalidated")} AND ${notLike(workflowJournal.activity_name, `%${NOTE_MARK}%`)})`;

/** The last run that passed of the factory whose run is listed. */
const LAST_PASSED = sql`(SELECT p.id FROM factory_runs p WHERE p.factory_id = factory_runs.factory_id AND p.status = 'passed' AND p.history_pruned_at IS NULL ORDER BY p.created_at DESC, p.id DESC LIMIT 1)`;

/** One figure of all attempts at the listed run. */
const ofAttempts = (figure: SQL): SQL =>
  sql`(SELECT ${figure} FROM ${runActivities} WHERE ${runActivities.run_id} = ${LISTED} AND ${eq(runActivities.activity_kind, ATTEMPT_ACTIVITY_KIND)})`;

const endedAs = (...statuses: ReadonlyArray<TerminalRunStatus>): Array<string> => statuses.flatMap((status) => CLOSING_EVENTS[status] ?? []);
const PASSED = endedAs("passed");
/** A run that somebody called off says nothing of the work, so it is not among these. */
const NOT_PASSED = endedAs("failed", "rejected", "timed_out");
/** What the judge gave at the step that an event tells of; null at a step without a judge. */
const score = sql`json_extract(${factoryEvents.payload_json}, '$.rubricScore')`.mapWith(Number);

/** The run list and its counts. */
export const makeRunList = (db: ControlPlaneSqlite) => {
  const filtered = (filter: RunListFilter): SQL | undefined => {
    const search = filter.search?.trim();
    return and(
      // Proposals are listed by themselves, or as the runs of their factory.
      filter.factoryId ? eq(factoryRuns.factory_id, filter.factoryId) : notAProposal,
      filter.status ? eq(factoryRuns.status, filter.status) : undefined,
      filter.bucket && filter.bucket !== "all" ? BUCKETS[filter.bucket] : undefined,
      filter.stage ? eq(factoryRuns.current_stage, filter.stage) : undefined,
      filter.parentRunId ? eq(factoryRuns.parent_run_id, filter.parentRunId) : filter.rootsOnly ? isNull(factoryRuns.parent_run_id) : undefined,
      filter.unannotatedOnly ? isNull(factoryRuns.human_verdict) : undefined,
      filter.onlyDisagreements
        ? or(and(eq(factoryRuns.human_verdict, "bad"), JUDGE_PASSED), and(eq(factoryRuns.human_verdict, "good"), not(JUDGE_PASSED)))
        : undefined,
      search ? matches(search) : undefined,
    );
  };

  return {
    /**
     * The runs of a filter, newest first, from the one after `after`, and how many the filter finds on all pages: of
     * the status it names, and of every status. It reads one run more than `limit`, which says whether there is another
     * page.
     */
    page: ({
      after,
      limit,
      ...filter
    }: RunListFilter & {
      readonly after?: { readonly createdAt: string; readonly id: string } | undefined;
      readonly limit: number;
    }): Effect.Effect<
      { readonly runs: ReadonlyArray<ListedRun>; readonly totalCount: number; readonly statusCounts: { readonly [status: string]: number } },
      ControlPlaneError
    > =>
      attempt("all", () => {
        const where = filtered(filter);
        const byStatus = db
          .select({ status: factoryRuns.status, n: count() })
          .from(factoryRuns)
          .where(filtered({ ...filter, status: undefined }))
          .groupBy(factoryRuns.status)
          .all();
        return {
          runs: db
            .select({
              ...getColumns(factoryRuns),
              manifest_json: sql.raw(RUN_MANIFEST_IN_LIST_SQL).mapWith(String),
              child_count: sql`(SELECT COUNT(*) FROM factory_runs c WHERE c.parent_run_id = ${LISTED})`.mapWith(Number),
              started_at: ofAttempts(sql`MIN(${runActivities.started_at})`).mapWith(String),
              worked_ms: ofAttempts(sql`SUM(${runActivities.duration_ms})`).mapWith(Number),
              working_since: ofAttempts(sql`MAX(${runActivities.started_at}) FILTER (WHERE ${isNull(runActivities.completed_at)})`).mapWith(String),
              step_count: stepsOf(LISTED).mapWith(Number),
              usual_step_count: stepsOf(LAST_PASSED).mapWith(Number),
            })
            .from(factoryRuns)
            .where(and(where, after && sql`(${factoryRuns.created_at}, ${factoryRuns.id}) < (${after.createdAt}, ${after.id})`))
            .orderBy(desc(factoryRuns.created_at), desc(factoryRuns.id))
            .limit(limit + 1)
            .all()
            // There may have been no attempt, and no run that passed.
            .map((run) => ({
              ...run,
              started_at: run.started_at || null,
              worked_ms: run.worked_ms || null,
              working_since: run.working_since || null,
              usual_step_count: run.usual_step_count || null,
            })),
          totalCount: db.select({ n: count() }).from(factoryRuns).where(where).get()?.n ?? 0,
          statusCounts: Object.fromEntries(byStatus.map(({ status, n }) => [status, n])),
        };
      }),

    /**
     * What came of the runs of each factory from one instant until another, which is left out. The log says when a run
     * ended and when the judge gave a score, and is read by type and time: this takes as long as that time held runs.
     */
    outcomes: (from: string, until: string): Effect.Effect<ReadonlyArray<RunOutcomes & { readonly factoryId: string }>, ControlPlaneError> =>
      attempt("all", () =>
        db
          .select({
            factoryId: factoryEvents.factory_id,
            passed: countIf(inArray(factoryEvents.event_type, PASSED)),
            failed: countIf(inArray(factoryEvents.event_type, NOT_PASSED)),
            count: count(score),
            average: avg(score).mapWith(Number),
            lowest: min(score).mapWith(Number),
            highest: max(score).mapWith(Number),
          })
          .from(factoryEvents)
          .where(
            and(
              inArray(factoryEvents.event_type, [...PASSED, ...NOT_PASSED, "run_stage_completed"]),
              gte(factoryEvents.occurred_at, from),
              lt(factoryEvents.occurred_at, until),
              ne(factoryEvents.factory_id, PROPOSAL_FACTORY_ID),
            ),
          )
          .groupBy(factoryEvents.factory_id)
          .all()
          .map(({ factoryId, passed, failed, count: scored, average, lowest, highest }) => ({
            factoryId: factoryId ?? "",
            passed,
            failed,
            scores: average === null || lowest === null || highest === null ? null : { count: scored, average, lowest, highest },
          })),
      ),

    /** The pass marks that factories have now, each once, the lowest first. */
    passMarks: (factoryIds: ReadonlyArray<string>): Effect.Effect<ReadonlyArray<number>, ControlPlaneError> =>
      attempt("all", () => [...new Set(factoryIds.map((id) => factoryPassMark(db, id)))].sort((a, b) => a - b)),

    /** When the first run was created, or null when there is none. */
    firstRunAt: (): Effect.Effect<string | null, ControlPlaneError> =>
      attempt("get", () => db.select({ at: factoryRuns.created_at }).from(factoryRuns).where(notAProposal).orderBy(asc(factoryRuns.created_at)).limit(1).get()?.at ?? null),

    /** How the runs of all factories do, by bucket, score and hour. */
    analytics: () =>
      attempt("all", () => {
        const cnt = count();
        const scoreBucket = sql`CASE
          WHEN ${factoryRuns.rubric_score} >= 90 THEN '90-100'
          WHEN ${factoryRuns.rubric_score} >= 80 THEN '80-89'
          WHEN ${factoryRuns.rubric_score} >= 70 THEN '70-79'
          ELSE '<70' END`.mapWith(String);
        const hour = sql`substr(${factoryRuns.created_at}, 1, 13) || ':00'`.mapWith(String);
        return {
          bucketCounts: db.select({ ...Record.map(BUCKETS, countIf), all: cnt }).from(factoryRuns).where(notAProposal).get() ?? {},
          scoreBuckets: db
            .select({ bucket: scoreBucket, cnt })
            .from(factoryRuns)
            .where(and(isNotNull(factoryRuns.rubric_score), notAProposal))
            .groupBy(scoreBucket)
            .orderBy(desc(max(factoryRuns.rubric_score)))
            .all(),
          /** The last 24 hours in which a run was created, the oldest first. */
          hourlyThroughput: db
            .select({
              hour,
              passed: countIf(eq(factoryRuns.status, "passed")),
              failed: countIf(inArray(factoryRuns.status, ["failed", "rejected"])),
              total: cnt,
            })
            .from(factoryRuns)
            .where(notAProposal)
            .groupBy(hour)
            .orderBy(desc(hour))
            .limit(24)
            .all()
            .reverse(),
        };
      }),
  };
};

export type RunList = ReturnType<typeof makeRunList>;
