/** The rubrics that verticals declare. */
import type { Effect } from "effect";
import { attempt, type ControlPlaneError, type ControlPlaneSqlite } from "@factorify/runtime";
import { rubrics } from "./schema";

export type RubricRow = typeof rubrics.$inferSelect;

/** Store a rubric as its vertical declares it. Joins the caller's transaction. */
export const upsertRubric = (db: ControlPlaneSqlite, rubric: RubricRow): void => {
  db.insert(rubrics).values(rubric).onConflictDoUpdate({ target: rubrics.id, set: rubric }).run();
};

export const makeRubrics = (db: ControlPlaneSqlite) => ({
  list: (): Effect.Effect<ReadonlyArray<RubricRow>, ControlPlaneError> =>
    attempt("all", () => db.select().from(rubrics).orderBy(rubrics.id).all()),
});

export type Rubrics = ReturnType<typeof makeRubrics>;
