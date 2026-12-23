/** Runs as the pages show them: one run, the filtered list, and the counts behind the dashboard. */
import { and, count, desc, eq, getColumns, inArray, isNotNull, isNull, max, ne, not, or, type SQL, sql } from "drizzle-orm";
import { type Effect, Record, Schema, Struct } from "effect";
import { attempt, type ControlPlaneError, type ControlPlaneSqlite } from "@factorify/runtime";
import { RUN_AI_PASSED_SQL, RUN_HAS_PENDING_APPROVAL_SQL, RUN_MANIFEST_IN_LIST_SQL, RUN_PASS_THRESHOLD_SQL } from "./control-plane-runs";
import { factoryRuns } from "./schema";

export type FactoryRunRow = typeof factoryRuns.$inferSelect;

/** A run and how many runs it started. */
type ListedRun = FactoryRunRow & { readonly child_count: number };

export const findRunRow = (db: ControlPlaneSqlite, id: string): FactoryRunRow | undefined =>
  db.select().from(factoryRuns).where(eq(factoryRuns.id, id)).get();

/** The factories and rubrics domains depend on this one, so what reads their tables stays SQL text. */
const passMark = sql.raw(RUN_PASS_THRESHOLD_SQL).mapWith(Number);
const JUDGE_PASSED = sql.raw(RUN_AI_PASSED_SQL);

/** A run with its pass mark, so a reader can tell whether its score passes. */
export const findRun = (db: ControlPlaneSqlite, id: string): (FactoryRunRow & { readonly pass_threshold: number }) | undefined =>
  db.select({ ...getColumns(factoryRuns), pass_threshold: passMark }).from(factoryRuns).where(eq(factoryRuns.id, id)).get();

/** The review queue's buckets, each as the condition its list filters by and its count counts. */
const BUCKETS = {
  /** Waits for a person. */
  "human-approval": or(eq(factoryRuns.status, "waiting-human-review"), sql.raw(RUN_HAS_PENDING_APPROVAL_SQL)),
  /** Passed, and no person has said whether it is any good. */
  unjudged: and(eq(factoryRuns.status, "passed"), isNull(factoryRuns.human_verdict)),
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

/** The run list and its counts. `proposalFactoryId` is Factorify's own factory: nobody reviews its runs, and they say nothing of how the others do. */
export const makeRunList = (db: ControlPlaneSqlite, proposalFactoryId: string) => {
  const notAProposal = ne(factoryRuns.factory_id, proposalFactoryId);

  const filtered = (filter: RunListFilter): SQL | undefined => {
    const search = filter.search?.trim();
    return and(
      filter.factoryId
        ? eq(factoryRuns.factory_id, filter.factoryId)
        : // What the review queue and the annotation pages ask for.
          filter.bucket || filter.unannotatedOnly || filter.onlyDisagreements
          ? notAProposal
          : undefined,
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
     * The runs of a filter, newest first, from the one after `after`, and how many the filter finds on all pages. It
     * reads one run more than `limit`, which says whether there is another page.
     */
    page: ({
      after,
      limit,
      ...filter
    }: RunListFilter & {
      readonly after?: { readonly createdAt: string; readonly id: string } | undefined;
      readonly limit: number;
    }): Effect.Effect<{ readonly runs: ReadonlyArray<ListedRun>; readonly totalCount: number }, ControlPlaneError> =>
      attempt("all", () => {
        const where = filtered(filter);
        return {
          runs: db
            .select({
              ...getColumns(factoryRuns),
              manifest_json: sql.raw(RUN_MANIFEST_IN_LIST_SQL).mapWith(String),
              // The outer run's id is text: in a select list Drizzle prints a column without its table, and would name the child's.
              child_count: sql`(SELECT COUNT(*) FROM factory_runs c WHERE c.parent_run_id = factory_runs.id)`.mapWith(Number),
            })
            .from(factoryRuns)
            .where(and(where, after && sql`(${factoryRuns.created_at}, ${factoryRuns.id}) < (${after.createdAt}, ${after.id})`))
            .orderBy(desc(factoryRuns.created_at), desc(factoryRuns.id))
            .limit(limit + 1)
            .all(),
          totalCount: db.select({ n: count() }).from(factoryRuns).where(where).get()?.n ?? 0,
        };
      }),

    /** How the runs of all factories do, by status, step, bucket, score and hour. */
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
          statusCounts: db.select({ status: factoryRuns.status, cnt }).from(factoryRuns).where(notAProposal).groupBy(factoryRuns.status).all(),
          stageCounts: db
            .select({ current_stage: factoryRuns.current_stage, cnt })
            .from(factoryRuns)
            .where(notAProposal)
            .groupBy(factoryRuns.current_stage)
            .orderBy(desc(cnt))
            .all(),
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
