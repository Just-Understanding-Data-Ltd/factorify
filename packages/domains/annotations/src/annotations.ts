/**
 * What people say about runs, all in one table: a reviewer's answer, a verdict on a run that has ended, how a
 * run did beside another one, or a remark. Every row has the same verdict, note and tags. What else a review
 * page asked for is in `data`, so each factory can have fields of its own.
 */
import { and, desc, eq, gt, inArray, isNotNull, isNull, lte, notExists, or, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { Effect, Option, Schema } from "effect";
import { attempt, type ControlPlaneError, type ControlPlaneSqlite, newId, parseJsonObject, parseStrings } from "@factorify/runtime";
import { type Annotation, type AnnotationVerdict, type Remarks, ReviewAttachmentSchema } from "@factorify/sdk/protocol";
import { annotations } from "./schema";

export interface NewAnnotation extends Remarks {
  readonly runId: string;
  readonly factoryId: string;
  readonly verdict: AnnotationVerdict;
  readonly reviewer: string;
  /** The review it was given at. */
  readonly review?: string | undefined;
  /** The comparison it was given in. */
  readonly comparison?: string | undefined;
  /** Whether the judge passed the run (1 or 0), or null when nothing judged it. */
  readonly aiPassed: number | null;
  readonly createdAt: string;
}

/** Keep what someone said about a run. Joins the caller's transaction, and returns the annotation's id. */
export const insertAnnotation = (db: ControlPlaneSqlite, said: NewAnnotation): string => {
  const id = newId("ann");
  db.insert(annotations)
    .values({
      id,
      run_id: said.runId,
      factory_id: said.factoryId,
      verdict: said.verdict,
      reviewer: said.reviewer,
      note: said.note ?? null,
      tags_json: JSON.stringify(said.tags ?? []),
      ai_passed: said.aiPassed,
      created_at: said.createdAt,
      review: said.review ?? null,
      data_json: JSON.stringify(said.data ?? {}),
      comparison_id: said.comparison ?? null,
      attachments_json: JSON.stringify(said.attachments ?? []),
    })
    .run();
  return id;
};

const decodeAttachments = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(ReviewAttachmentSchema)));

/** The tags, the page's own fields and the attachments of a row, or none for a row that has gone. */
export const readRemarks = (row: {
  readonly tags_json: string | null;
  readonly data_json: string | null;
  readonly attachments_json: string | null;
}): Pick<Annotation, "tags" | "data" | "attachments"> => ({
  tags: parseStrings(row.tags_json),
  data: parseJsonObject(row.data_json),
  attachments: Option.getOrElse(decodeAttachments(row.attachments_json), () => []),
});

/** The tags, fields and attachments that hold something. A workflow is not given empty ones. */
export const filledIn = ({ tags, data, attachments }: Remarks) => ({
  ...(tags && tags.length > 0 ? { tags } : {}),
  ...(data && Object.keys(data).length > 0 ? { data } : {}),
  ...(attachments && attachments.length > 0 ? { attachments } : {}),
});

export interface AnnotationFilter {
  readonly factoryId?: string | undefined;
  readonly runId?: string | undefined;
  readonly verdict?: AnnotationVerdict | undefined;
  readonly reviewer?: string | undefined;
  readonly review?: string | undefined;
  readonly tag?: string | undefined;
  /** Text in the note, a tag, the page's own fields, or the run's title or id. */
  readonly search?: string | undefined;
  /** Those after `since` until `until`. */
  readonly within?: { readonly since: string; readonly until: string } | undefined;
}

interface AnnotationPage {
  readonly limit: number;
  /** The last one of the page before. */
  readonly after?: { readonly createdAt: string; readonly id: string } | undefined;
}

/** The run's title, or its id once retention has removed the run. */
const RUN_TITLE = sql`COALESCE((SELECT title FROM factory_runs WHERE factory_runs.id = ${annotations.run_id}), ${annotations.run_id})`.mapWith(String);

const matches = (filter: AnnotationFilter): SQL | undefined => {
  const { factoryId, runId, verdict, reviewer, review, tag, within } = filter;
  const search = filter.search?.trim().toLowerCase();
  const holds = (text: SQL | typeof annotations.note) => sql`instr(lower(${text}), ${search}) > 0`;
  return and(
    factoryId ? eq(annotations.factory_id, factoryId) : undefined,
    runId ? eq(annotations.run_id, runId) : undefined,
    verdict ? eq(annotations.verdict, verdict) : undefined,
    reviewer ? eq(annotations.reviewer, reviewer) : undefined,
    review ? eq(annotations.review, review) : undefined,
    within ? and(gt(annotations.created_at, within.since), lte(annotations.created_at, within.until)) : undefined,
    tag ? sql`EXISTS (SELECT 1 FROM json_each(${annotations.tags_json}) WHERE value = ${tag})` : undefined,
    search ? or(holds(annotations.note), holds(sql`${annotations.tags_json}`), holds(sql`${annotations.data_json}`), holds(sql`${annotations.run_id}`), holds(RUN_TITLE)) : undefined,
  );
};

/** The verdicts on a run by itself. How it did beside another one says nothing of whether it is good enough. */
const JUDGES_THE_RUN = ["good", "bad", "rewind"] as const satisfies ReadonlyArray<AnnotationVerdict>;

/** What the last person to judge a run said of it, and at which review if it was not over yet. Joins the caller's transaction. */
export const lastVerdictOn = (
  db: ControlPlaneSqlite,
  runId: string,
): { readonly verdict: AnnotationVerdict; readonly review: string | null; readonly at: string } | undefined =>
  db
    .select({ verdict: annotations.verdict, review: annotations.review, at: annotations.created_at })
    .from(annotations)
    .where(and(eq(annotations.run_id, runId), inArray(annotations.verdict, JUDGES_THE_RUN)))
    .orderBy(desc(annotations.created_at), desc(sql`rowid`))
    .limit(1)
    .get();

const later = alias(annotations, "later");

/**
 * Whether this is still what the person thinks. Each answer at a review is about work of its own, and only a verdict on
 * the run once it was over changes it. What was sent back had been judged too, and was then done again.
 */
const stands = (db: ControlPlaneSqlite): SQL | undefined =>
  or(
    eq(annotations.verdict, "rewind"),
    notExists(
      db
        .select({ id: later.id })
        .from(later)
        .where(
          and(
            eq(later.run_id, annotations.run_id),
            eq(later.reviewer, annotations.reviewer),
            isNull(later.review),
            inArray(later.verdict, JUDGES_THE_RUN),
            sql`(${later.created_at}, later.rowid) > (${annotations.created_at}, annotations.rowid)`,
          ),
        ),
    ),
  );

/** The annotations service on the control-plane database. */
export const makeAnnotations = (db: ControlPlaneSqlite) => ({
  /** A page of the annotations that match, newest first. */
  list: (
    filter: AnnotationFilter,
    { limit, after }: AnnotationPage,
  ): Effect.Effect<{ readonly annotations: ReadonlyArray<Annotation>; readonly hasMore: boolean }, ControlPlaneError> =>
    attempt("all", () => {
      const found = db
        .select({ row: annotations, runTitle: RUN_TITLE })
        .from(annotations)
        .where(and(matches(filter), after ? sql`(${annotations.created_at}, ${annotations.id}) < (${after.createdAt}, ${after.id})` : undefined))
        .orderBy(desc(annotations.created_at), desc(annotations.id))
        .limit(limit + 1)
        .all();
      return {
        hasMore: found.length > limit,
        annotations: found.slice(0, limit).map(({ row, runTitle }) => ({
          id: row.id,
          runId: row.run_id,
          runTitle,
          factoryId: row.factory_id,
          verdict: row.verdict,
          reviewer: row.reviewer,
          note: row.note,
          ...readRemarks(row),
          review: row.review,
          judgePassed: row.ai_passed === null ? null : row.ai_passed === 1,
          comparison: row.comparison_id,
          createdAt: row.created_at,
        })),
      };
    }),

  /** How many match, and beside each verdict on a run by itself the judge's. One that its reviewer changed since is left out of these. */
  summary: (
    filter: AnnotationFilter,
  ): Effect.Effect<
    { readonly total: number; readonly judged: ReadonlyArray<{ readonly runId: string; readonly aiPass: boolean; readonly humanPass: boolean }> },
    ControlPlaneError
  > =>
    attempt("all", () => ({
      total: db.$count(annotations, matches(filter)).sync(),
      judged: db
        .select({ runId: annotations.run_id, aiPassed: annotations.ai_passed, verdict: annotations.verdict })
        .from(annotations)
        .where(and(matches(filter), isNotNull(annotations.ai_passed), inArray(annotations.verdict, JUDGES_THE_RUN), stands(db)))
        .all()
        .map(({ runId, aiPassed, verdict }) => ({ runId, aiPass: aiPassed === 1, humanPass: verdict === "good" })),
    })),
});

export type Annotations = ReturnType<typeof makeAnnotations>;
