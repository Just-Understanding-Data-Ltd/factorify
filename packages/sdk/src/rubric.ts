/** Judging by criterion: what a rubric's criteria are, and the verdict that a result for each comes to. */
import { Effect, Result, Schema } from "effect";
import { StepError } from "./journal";
import { type CriterionResult, passes } from "./protocol";

/** What a criterion says, under the id it has in `criteria`. */
export interface Criterion {
  /** What must be true of the work. The judge and people read it. */
  readonly label: string;
  /** How much its score counts beside the others. 1 by default. */
  readonly weight?: number;
  /** Failing it fails the work, whatever the score. False by default. */
  readonly blocker?: boolean;
}
/** Criteria by their ids, for a factory's rubric and for a judge that checks them in code. */
export type Criteria = { readonly [id: string]: Criterion };

/** What code found of one criterion. */
export interface Checked {
  readonly passed: boolean;
  /** 0 to 100. Everything when it passed and nothing when it did not, by default. */
  readonly score?: number;
  /** What in the work decided it and, if it failed, what to change. */
  readonly evidence?: string;
}

const RubricCriterionSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  label: Schema.String,
  /** How much its score counts beside the others. */
  weight: Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0, { expected: "a weight of 0 or more" }))),
  /** Failing it fails the work, whatever the score. */
  hardBlocker: Schema.Boolean,
});
export type RubricCriterion = typeof RubricCriterionSchema.Type;

interface Named {
  readonly id: string;
}

/** Whether both have the same id. A space around one is a slip, in a rubric as in an answer. */
const isSame = (one: Named, other: Named): boolean => one.id.trim() === other.id.trim();

/** The first id that is there twice. */
const twice = (items: ReadonlyArray<Named>): string | undefined =>
  items.find((item, place) => items.findIndex((each) => isSame(each, item)) < place)?.id;

const eachOnce = Schema.makeFilter((criteria: ReadonlyArray<RubricCriterion | string>) => {
  const id = twice(criteria.filter((each) => typeof each !== "string"));
  return id === undefined ? undefined : `Two criteria have the id "${id}"`;
});
const decodeGiven = Schema.decodeResult(Schema.fromJsonString(Schema.Array(Schema.Union([Schema.String, RubricCriterionSchema])).pipe(Schema.check(eachOnce))));
/** What is wrong with the criteria that a vertical gives, if anything. It may give none, and sentences that only people read. */
export const wrongCriteria = (criteriaJson: string): string | undefined => Result.match(decodeGiven(criteriaJson), { onFailure: ({ message }) => message, onSuccess: () => undefined });

const Criteria = Schema.NonEmptyArray(RubricCriterionSchema).pipe(Schema.check(eachOnce));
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

/** Results by the ids of their criteria, as a list. */
export const listed = (results: { readonly [id: string]: Checked }): GivenCriteria => ({
  criteria: Object.entries(results).map(([id, { passed, score = passed ? 100 : 0, evidence = "" }]) => ({ id, score, passed, evidence })),
});

/** What to ask an agent for, after what the workflow wants judged. */
export const criteriaPrompt = (criteria: ReadonlyArray<RubricCriterion>): string =>
  ["Judge the work on each of these criteria by itself. Give one result for each, under its id:", ...criteria.map(({ id, label }) => `- ${id.trim()}: ${label}`)].join("\n");

/** Why the results are not one for each criterion, if they are not. */
export const misfitOf = (criteria: ReadonlyArray<RubricCriterion>, results: ReadonlyArray<CriterionResult>): string | undefined => {
  const repeated = twice(results);
  if (repeated !== undefined) return `it judged "${repeated}" twice`;
  const madeUp = results.find((result) => !criteria.some((each) => isSame(each, result)));
  if (madeUp) return `it judged "${madeUp.id}", which is not in the rubric`;
  const leftOut = criteria.find((criterion) => !results.some((each) => isSame(each, criterion)));
  return leftOut && `it said nothing on "${leftOut.id}"`;
};

/**
 * The mean of the scores by weight, to one decimal, as it is shown. Without any weight they all count the
 * same. Weights are taken as parts of the largest, so that no sum of them is too large for a number.
 */
const weightedScore = (judged: ReadonlyArray<{ readonly weight: number; readonly score: number }>): number => {
  const largest = Math.max(...judged.map(({ weight }) => weight));
  const parts = judged.map(({ weight, score }) => ({ part: largest > 0 ? weight / largest : 1, score }));
  const mean = parts.reduce((sum, { part, score }) => sum + part * score, 0) / parts.reduce((sum, { part }) => sum + part, 0);
  // Fewer digits than a number holds: 84.95 may come out as 84.94999999999999, which must not round down.
  return Math.round(Number((mean * 10).toPrecision(12))) / 10;
};

/** The verdict that one result for each criterion comes to. */
export const verdictOf = (criteria: ReadonlyArray<RubricCriterion>, results: ReadonlyArray<CriterionResult>, passMark: number) => {
  const judged = criteria.flatMap((criterion) =>
    results.flatMap((result) => (isSame(result, criterion) ? [{ ...criterion, score: result.score, passed: result.passed, evidence: result.evidence }] : [])),
  );
  const score = weightedScore(judged);
  const failed = judged.filter(({ passed }) => !passed);
  const blockers = failed.filter(({ hardBlocker }) => hardBlocker).length;
  const passed = passes({ score, blockers }, passMark);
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
