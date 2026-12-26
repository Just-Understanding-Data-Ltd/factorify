/**
 * What a proposal learns from: finished runs of one arm, chosen by what judges and people said of them or by
 * what they earned.
 */
import { sql } from "drizzle-orm";
import { Schema } from "effect";
import { ATTEMPT_ACTIVITY_KIND, factoryPassThresholdSql, fellBackIn, lastRecordedFor, type MeasuredRun, measuredRuns } from "@domains/factory-runs";
import { type EvidenceTrace, type GoodExample, promptChars } from "@factorify/optimizer/proposal";
import { type ControlPlaneSqlite, median } from "@factorify/runtime";
import type { MeasuredLearning, RewardFormula, RewardTerm } from "@factorify/sdk/factory-settings";
import { type ArmObjectives, harvestGoldenFewShots } from "./gepa";
import { ENDING_EVENTS } from "./proposals";
import { calledGood, exampleOf, remarksOn, traceOf, workOf } from "./run-evidence";

/** The most characters of all runs that went wrong, and of those and the good examples together, counted as they are sent. */
const TRACES_CHARS = 24_000;
const EVIDENCE_CHARS = 30_000;
const MAX_GOOD_EXAMPLES = 3;
/** How many of the latest runs an arm's figures and good examples are taken from. */
const RECENT_RUNS = 100;
/** Runs that may hold a lesson are read a page at a time, and no further back than this many. */
const PAGE_RUNS = 25;
const MOST_RUNS_READ = 250;

interface EvidenceQuery {
  readonly factoryId: string;
  readonly arm: { readonly id: string; readonly slug: string };
  /** Whose answers are shown. */
  readonly agent: string;
  readonly maxTraces: number;
}

interface Evidence {
  readonly traces: ReadonlyArray<EvidenceTrace>;
  readonly goodExamples: ReadonlyArray<GoodExample>;
}

const newest = (times: ReadonlyArray<string>): string => times.reduce((a, b) => (a > b ? a : b), "");

const RunRows = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    title: Schema.String,
    status: Schema.String,
    score: Schema.NullOr(Schema.Number),
    human_verdict: Schema.NullOr(Schema.String),
    ended_at: Schema.NullOr(Schema.String),
  }),
);
type FinishedRun = (typeof RunRows.Type)[number];

/**
 * The run as a lesson, or undefined when it is none. Only a judge or a person can say that the work was not
 * good enough. Why a run failed says nothing about that: a crash, a timeout and a check of the workflow's own
 * look alike here.
 */
const lessonOf = (db: ControlPlaneSqlite, run: FinishedRun, agent: string, passMark: number) => {
  const remarks = remarksOn(db, run.id);
  const rejected = run.status === "rejected";
  const sentBack = !rejected && remarks.some(({ verdict }) => verdict === "rewind");
  const { answer, verdict, returned, lastScore } = workOf(db, run.id, agent, sentBack);
  // A score that was given afterwards overrules the judge, and a person who called the work good overrules both.
  const corrected = !returned && run.score !== lastScore ? run.score : null;
  const score = corrected ?? verdict?.score ?? null;
  const problem = rejected
    ? "rejected by a reviewer"
    : sentBack
      ? "sent back by a reviewer"
      : run.human_verdict === "bad"
        ? "marked bad by a person"
        : calledGood(db, run.id, corrected === null ? (verdict?.finishedAt ?? "") : undefined)
          ? undefined
          : score !== null && score < passMark
            ? "below the pass mark"
            : corrected === null && (verdict?.blockers ?? 0) > 0
              ? "stopped by a hard blocker"
              : undefined;
  const trace = problem === undefined ? undefined : traceOf(run, { problem, score, answer, verdict, remarks });
  return trace && { trace, at: newest([run.ended_at ?? "", ...remarks.map(({ at }) => at)]) };
};

/**
 * The latest runs of the arm whose work was not good enough, and some that went well, all without a fallback. `newestLessonAt` is when
 * the newest of the first ended or was last remarked on, undefined when there are none.
 */
export const collectProposalEvidence = (
  db: ControlPlaneSqlite,
  { factoryId, arm, agent, passMark, maxTraces }: EvidenceQuery & { readonly passMark: number },
): Evidence & { readonly newestLessonAt: string | undefined } => {
  // When a run ended is in its events: a later annotation or score changes its row's `updated_at`.
  const finished = (condition: ReturnType<typeof sql>, limit: number, offset = 0): ReadonlyArray<FinishedRun> =>
    Schema.decodeUnknownSync(RunRows)(
      db.all(sql`SELECT id, title, status, rubric_score AS score, human_verdict,
          (SELECT MAX(e.occurred_at) FROM factory_events e WHERE e.run_id = r.id AND e.event_type IN ${ENDING_EVENTS}) AS ended_at
        FROM factory_runs r
        WHERE factory_id = ${factoryId} AND arm_id IN (${arm.id}, ${arm.slug}) AND NOT ${fellBackIn(sql`r.answered_by_json`)} AND ${condition}
        ORDER BY updated_at DESC, id LIMIT ${limit} OFFSET ${offset}`),
    );
  const turnedDown = sql`(status = 'rejected' OR (status IN ('passed', 'failed')
    AND (rubric_score < ${passMark} OR blocker_count > 0 OR human_verdict <> 'good'
      OR EXISTS (SELECT 1 FROM annotations a WHERE a.run_id = r.id AND a.verdict = 'rewind'))))`;

  const traces: Array<EvidenceTrace> = [];
  let newestLessonAt: string | undefined;
  /** Whether there is room for more. */
  const add = (run: FinishedRun): boolean => {
    const lesson = lessonOf(db, run, agent, passMark);
    if (!lesson) return true;
    if (promptChars([...traces, lesson.trace]) > TRACES_CHARS) return false;
    traces.push(lesson.trace);
    newestLessonAt = newest([newestLessonAt ?? "", lesson.at]);
    return traces.length < maxTraces;
  };
  for (let read = 0; read < MOST_RUNS_READ; read += PAGE_RUNS) {
    const page = finished(turnedDown, PAGE_RUNS, read);
    if (!page.every(add) || page.length < PAGE_RUNS) break;
  }
  if (traces.length === 0) return { traces, goodExamples: [], newestLessonAt };

  const passed = finished(sql`status = 'passed'`, RECENT_RUNS).map((run) => ({ ...run, humanVerdict: run.human_verdict }));
  const goodExamples: Array<GoodExample> = [];
  for (const run of harvestGoldenFewShots(passed, { minScore: passMark, max: MAX_GOOD_EXAMPLES })) {
    const example = exampleOf(run, workOf(db, run.id, agent));
    if (example && promptChars(traces) + promptChars([...goodExamples, example]) <= EVIDENCE_CHARS) goodExamples.push(example);
  }
  return { traces, goodExamples, newestLessonAt };
};

const rounded = (value: number): string => String(Number(value.toFixed(4)));

/** A metric by its name, and by its hours when the formula counts it at more than one age. */
const labelOf = ({ metrics }: RewardFormula, { metric, afterHours }: RewardTerm): string =>
  afterHours && metrics.filter((other) => other.metric === metric).length > 1 ? `${metric} (${afterHours.from}-${afterHours.to}h)` : metric;

/** Says what a run earned, and what was measured of it beside the median of all these runs. */
const besideOthers = (formula: RewardFormula, cohort: ReadonlyArray<MeasuredRun>) => {
  const medians = formula.metrics.map((_term, at) => median(cohort.flatMap(({ metrics }) => metrics[at]?.measurement.value ?? [])));
  return ({ reward, metrics }: MeasuredRun): string => {
    const each = metrics.map(({ term, measurement }, at) => `${labelOf(formula, term)} ${rounded(measurement.value)} (median ${rounded(medians[at] ?? 0)})`);
    return `measured reward (${rounded(reward)}): ${each.join("; ")}`;
  };
};

/** What the first of these runs show, this many at most, past those of which there is nothing to read. */
const shownBy = <A>(runs: ReadonlyArray<MeasuredRun>, most: number, show: (run: MeasuredRun) => A | undefined): ReadonlyArray<A> => {
  const shown: Array<A> = [];
  for (const run of runs) {
    if (shown.length >= most) break;
    const found = show(run);
    if (found !== undefined) shown.push(found);
  }
  return shown;
};

/** As many of both as there is room for, taking turns, so that long texts of the one leave room for the other. */
const inTurns = (lessons: ReadonlyArray<EvidenceTrace>, examples: ReadonlyArray<GoodExample>): Evidence => {
  const traces: Array<EvidenceTrace> = [];
  const goodExamples: Array<GoodExample> = [];
  for (let turn = 0; turn < Math.max(lessons.length, examples.length); turn += 1) {
    const [lesson, example] = [lessons[turn], examples[turn]];
    if (lesson && promptChars([...traces, lesson]) + promptChars(goodExamples) <= EVIDENCE_CHARS) traces.push(lesson);
    if (example && promptChars(traces) + promptChars([...goodExamples, example]) <= EVIDENCE_CHARS) goodExamples.push(example);
  }
  return { traces, goodExamples };
};

type MeasuredEvidence =
  | { readonly kind: "not_enough_runs"; readonly cohortSize: number }
  | { readonly kind: "nothing_to_learn"; readonly cohortSize: number; readonly reason: string }
  /** `newestLessonAt` is when the newest of the cohort passed, or something that it earns by was last recorded. */
  | (Evidence & { readonly kind: "ready"; readonly cohortSize: number; readonly newestLessonAt: string });

/**
 * The runs that earned least and those that earned most, of the latest ones of the arm that were measured in full.
 * When many earned the same, both shares can reach into those: they are then the worst only if nothing earned
 * less, and the best only if nothing earned more.
 */
export const collectMeasuredEvidence = (
  db: ControlPlaneSqlite,
  { factoryId, arm, agent, learning, maxTraces }: EvidenceQuery & { readonly learning: MeasuredLearning },
): MeasuredEvidence => {
  const { formula, minRuns, worst, best } = learning;
  const cohort = measuredRuns(db, { factoryId, arm, formula, limit: Math.max(RECENT_RUNS, minRuns) });
  const cohortSize = cohort.length;
  if (cohortSize < minRuns) return { kind: "not_enough_runs", cohortSize };

  // Of two that earned the same, the one that passed last comes first.
  const ranked = [...cohort].sort((a, b) => a.reward - b.reward);
  const part = (share: number): number => Math.max(1, Math.floor(cohortSize * share));
  const [low, high] = [ranked.slice(0, part(worst)), ranked.slice(-part(best)).reverse()];
  const apart = (runs: ReadonlyArray<MeasuredRun>, others: ReadonlyArray<MeasuredRun>) =>
    runs.filter(({ reward }) => reward === runs[0]?.reward || !others.some((other) => other.reward === reward));
  // A person overrules what was measured.
  const least = apart(low, high).filter(({ id }) => !calledGood(db, id));
  const most = apart(high, low).filter(({ humanVerdict }) => humanVerdict === null || humanVerdict === "good");
  const measured = besideOthers(formula, cohort);
  const { traces, goodExamples } = inTurns(
    shownBy(least, maxTraces, (run) => traceOf(run, { ...workOf(db, run.id, agent), problem: `low ${measured(run)}`, score: run.score, remarks: remarksOn(db, run.id) })),
    shownBy(most, maxTraces, (run) => exampleOf(run, workOf(db, run.id, agent), `high ${measured(run)}`)),
  );

  const rewardOf = (shown: { readonly runId: string } | undefined) => cohort.find(({ id }) => id === shown?.runId)?.reward;
  const [lowest, highest] = [rewardOf(traces[0]), rewardOf(goodExamples[0])];
  const nothing = (reason: string): MeasuredEvidence => ({ kind: "nothing_to_learn", cohortSize, reason });
  if (lowest === undefined || highest === undefined) return nothing(`arm "${arm.slug}" has no usable worst and best measured runs to compare`);
  if (lowest === highest) return nothing(`the worst and best measured runs of arm "${arm.slug}" do not differ in reward`);
  const newestLessonAt = newest([lastRecordedFor(db, formula, cohort) ?? "", ...cohort.map(({ passedAt }) => passedAt)]);
  return { kind: "ready", cohortSize, traces, goodExamples, newestLessonAt };
};

const ObjectiveRows = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    factory_id: Schema.String,
    slug: Schema.String,
    status: Schema.String,
    config_json: Schema.String,
    trials: Schema.Number,
    successes: Schema.Number,
    reward_sum: Schema.Number,
    total_cost_millicents: Schema.Number,
    agreement: Schema.NullOr(Schema.Number),
    work_ms: Schema.NullOr(Schema.Number),
  }),
);

interface MeasuredArm extends ArmObjectives {
  readonly factoryId: string;
  readonly slug: string;
  readonly config_json: string;
}

/** The latest runs that ended and count for the arm `a`, by one of the names that runs may have for it: SQLite takes them from the index in order only by one at a time. The plus keeps it from the index of `counted_arm_id`, which is null for nearly every run. */
const latestBy = (named: string) =>
  sql.raw(`SELECT * FROM (SELECT id, created_at FROM factory_runs
    WHERE factory_id = a.factory_id AND ${named} AND status IN ('passed', 'failed', 'rejected')
    ORDER BY created_at DESC, id DESC LIMIT ${RECENT_RUNS})`);

/** The arms of a factory, or of all, with what they achieved: the figures `computeParetoFrontier` compares within one. */
export const measureArms = (db: ControlPlaneSqlite, factoryId?: string): ReadonlyArray<MeasuredArm> =>
  Schema.decodeUnknownSync(ObjectiveRows)(
    db.all(sql`SELECT a.id, a.factory_id, a.slug, a.status, a.config_json, a.trials, a.successes, a.reward_sum, a.total_cost_millicents,
        AVG((r.rubric_score >= ${sql.raw(factoryPassThresholdSql("a.factory_id"))} AND COALESCE(r.blocker_count, 0) = 0) = (r.human_verdict = 'good'))
          FILTER (WHERE r.rubric_score IS NOT NULL) AS agreement,
        AVG((SELECT SUM(t.duration_ms) FROM run_activities t WHERE t.run_id = r.id AND t.activity_kind = ${ATTEMPT_ACTIVITY_KIND})) AS work_ms
      FROM bandit_arms a LEFT JOIN factory_runs r ON r.id IN (
        SELECT id FROM (${latestBy("arm_id = a.id AND +counted_arm_id IS NULL")} UNION ${latestBy("arm_id = a.slug AND +counted_arm_id IS NULL")} UNION ${latestBy("counted_arm_id = a.id")}) ORDER BY created_at DESC, id DESC LIMIT ${RECENT_RUNS})
      ${factoryId ? sql`WHERE a.factory_id = ${factoryId}` : sql``} GROUP BY a.id ORDER BY a.rowid`),
  ).map((row) => ({
    armId: row.id,
    factoryId: row.factory_id,
    slug: row.slug,
    status: row.status,
    config_json: row.config_json,
    trials: row.trials,
    quality0to1: row.trials > 0 ? row.reward_sum / row.trials : 0,
    humanAgreement0to1: row.agreement ?? 0,
    costMillicentsPerPass: row.successes > 0 ? row.total_cost_millicents / row.successes : Infinity,
    avgWorkMs: row.work_ms ?? Infinity,
  }));
