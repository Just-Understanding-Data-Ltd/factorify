/** The rubrics that verticals declare. */
import { type Effect, Option, Schema } from "effect";
import { attempt, type ControlPlaneError, type ControlPlaneSqlite } from "@factorify/runtime";
import type { CriterionSchema } from "./rubric-schema";
import { rubrics } from "./schema";

export type RubricRow = typeof rubrics.$inferSelect;

const StoredCriterion = Schema.Struct({ id: Schema.String, label: Schema.String, weight: Schema.optionalKey(Schema.Finite), hardBlocker: Schema.optionalKey(Schema.Boolean) });
const decodeCriteria = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Union([Schema.String, StoredCriterion]))));

/** The criteria that a rubric's row holds: as `defineFactory` writes them, or as plain sentences. None where they are something else. */
export const criteriaOf = (criteriaJson: string | undefined): ReadonlyArray<typeof CriterionSchema.Type> =>
  Option.getOrElse(decodeCriteria(criteriaJson), () => []).map((stored) => {
    if (typeof stored === "string") return { label: stored };
    const { hardBlocker, ...criterion } = stored;
    return { ...criterion, ...(hardBlocker === undefined ? {} : { blocker: hardBlocker }) };
  });

/** Store a rubric as its vertical declares it. Joins the caller's transaction. */
export const upsertRubric = (db: ControlPlaneSqlite, rubric: RubricRow): void => {
  db.insert(rubrics).values(rubric).onConflictDoUpdate({ target: rubrics.id, set: rubric }).run();
};

export const makeRubrics = (db: ControlPlaneSqlite) => ({
  list: (): Effect.Effect<ReadonlyArray<RubricRow>, ControlPlaneError> =>
    attempt("all", () => db.select().from(rubrics).orderBy(rubrics.id).all()),
});

export type Rubrics = ReturnType<typeof makeRubrics>;
