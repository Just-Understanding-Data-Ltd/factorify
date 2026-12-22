/** Judging by criterion: what a rubric's criteria are, and the verdict that a result for each comes to. */
import { Effect, Schema } from "effect";
import { StepError } from "./journal";
import type { CriterionResult } from "./protocol";

const RubricCriterionSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  label: Schema.String,
  /** How much its score counts beside the others. */
  weight: Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  /** Failing it fails the work, whatever the score. */
  hardBlocker: Schema.Boolean,
});
export type RubricCriterion = typeof RubricCriterionSchema.Type;

/** The first id that is there twice. */
const twice = (items: ReadonlyArray<{ readonly id: string }>): string | undefined =>
  items.find(({ id }, place) => items.findIndex((each) => each.id === id) < place)?.id;

const Criteria = Schema.NonEmptyArray(RubricCriterionSchema).pipe(
  Schema.check(
    Schema.makeFilter((criteria) => {
      const id = twice(criteria);
      return id === undefined ? undefined : `Two criteria have the id "${id}"`;
    }),
  ),
);
const decodeCriteria = Schema.decodeEffect(Schema.fromJsonString(Criteria));

/** The criteria in the JSON text a run gets from its factory. */
export const readCriteria = (rubric: string | undefined): Effect.Effect<ReadonlyArray<RubricCriterion>, StepError> =>
  Effect.mapError(
    decodeCriteria(rubric ?? "[]"),
    ({ message }) => new StepError({ signature: "rubric_unreadable", message: `The factory's rubric has no criteria to judge by: ${message}` }),
  );

/** What a judge answers with when it goes by criterion. */
export const GivenCriteria = Schema.Struct({
  criteria: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      score: Schema.Finite.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 100 }))),
      passed: Schema.Boolean,
      evidence: Schema.String.annotate({ description: "What in the work decided it and, if it failed, what to change" }),
    }),
  ),
});
export type GivenCriteria = typeof GivenCriteria.Type;

/** What to ask an agent for, after what the workflow wants judged. */
export const criteriaPrompt = (criteria: ReadonlyArray<RubricCriterion>): string =>
  ["Judge the work on each of these criteria by itself. Give one result for each, under its id:", ...criteria.map(({ id, label }) => `- ${id}: ${label}`)].join("\n");

/** Why the results are not one for each criterion, if they are not. */
export const misfitOf = (criteria: ReadonlyArray<RubricCriterion>, results: ReadonlyArray<CriterionResult>): string | undefined => {
  const repeated = twice(results);
  if (repeated !== undefined) return `it judged "${repeated}" twice`;
  const madeUp = results.find(({ id }) => !criteria.some((each) => each.id === id));
  if (madeUp) return `it judged "${madeUp.id}", which is not in the rubric`;
  const leftOut = criteria.find(({ id }) => !results.some((each) => each.id === id));
  return leftOut && `it said nothing on "${leftOut.id}"`;
};

/** The mean of the scores by weight, to one decimal, as it is shown. Without any weight they all count the same. */
const weightedScore = (judged: ReadonlyArray<{ readonly weight: number; readonly score: number }>): number => {
  const total = judged.reduce((sum, { weight }) => sum + weight, 0);
  const mean = judged.reduce((sum, { weight, score }) => sum + score * (total > 0 ? weight / total : 1 / judged.length), 0);
  return Math.round(mean * 10) / 10;
};

/** The verdict that one result for each criterion comes to. */
export const verdictOf = (criteria: ReadonlyArray<RubricCriterion>, results: ReadonlyArray<CriterionResult>, passMark: number) => {
  const judged = criteria.flatMap(({ id, label, weight, hardBlocker }) =>
    results.flatMap((result) => (result.id === id ? [{ id, label, weight, hardBlocker, score: result.score, passed: result.passed, evidence: result.evidence }] : [])),
  );
  const score = weightedScore(judged);
  const failed = judged.filter(({ passed }) => !passed);
  const blockers = failed.filter(({ hardBlocker }) => hardBlocker).length;
  const passed = score >= passMark && blockers === 0;
  // Work can be turned down without failing a criterion. The next draft must still hear why.
  const toChange = passed || failed.length > 0 ? failed : judged.filter((each) => each.score < passMark);
  return {
    score,
    blockers,
    note: toChange.map(({ label, evidence }) => (evidence ? `${label}: ${evidence}` : label)).join("\n"),
    passed,
    criteria: judged.map(({ id, score, passed, evidence }) => ({ id, score, passed, evidence })),
  };
};
