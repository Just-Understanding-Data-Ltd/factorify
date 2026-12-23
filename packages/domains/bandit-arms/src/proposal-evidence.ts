/**
 * What a proposal learns from: the finished runs of one arm, read from the runs, their journals and what
 * people said about them. The control-plane tables read here have no Drizzle definition yet, so rows come
 * through parameterised Drizzle `sql` and are decoded with a schema.
 */
import { sql } from "drizzle-orm";
import { Option, Schema } from "effect";
import {
  ATTEMPT_ACTIVITY_KIND,
  latestRewardMetricRecordedAt,
  listRunEntries,
  rewardMetricKeys,
  type StrictReward,
  strictRewardsForRuns,
} from "@factorify/factory-runs";
import { decodeStrings, type ControlPlaneSqlite } from "@factorify/runtime";
import type { ResolvedLearnFrom, RewardFormula } from "@factorify/sdk/factory-settings";
import { CriterionResultSchema, type RunEntry } from "@factorify/sdk/protocol";
import { type ArmObjectives, harvestGoldenFewShots } from "./gepa";
import { endedAt } from "./proposals";

/**
 * The most characters of one text, of one run, of all runs that went wrong, and of those and the good examples
 * together. Counted as they are sent, since one character of text can take six there.
 */
const TEXT_CHARS = 400;
const FEEDBACK_CHARS = 1_000;
const TITLE_CHARS = 200;
const OUTPUT_CHARS = 2_000;
const RUN_CHARS = 5_000;
const TRACES_CHARS = 24_000;
const EVIDENCE_CHARS = 30_000;
const MAX_NOTES = 5;
const MAX_FINDINGS = 10;
const MAX_GOOD_EXAMPLES = 3;
/** How many of the latest runs an arm's figures and good examples are taken from. */
const RECENT_RUNS = 100;
/** Runs that may hold a lesson are read a page at a time, and no further back than this many. */
const PAGE_RUNS = 25;
const MOST_RUNS_READ = 250;

export type EvidenceTrace = {
  readonly runId: string;
  readonly title: string;
  readonly problem: string;
  readonly score?: number;
  readonly findings: ReadonlyArray<string>;
  readonly notes: ReadonlyArray<string>;
  readonly output?: string;
};
export type GoodExample = {
  readonly runId: string;
  readonly title: string;
  readonly output: string;
  readonly feedback?: string;
};
export interface ProposalEvidence {
  readonly traces: ReadonlyArray<EvidenceTrace>;
  readonly goodExamples: ReadonlyArray<GoodExample>;
  /** When the newest of these runs ended or was last remarked on; undefined when there are none. */
  readonly newestLessonAt: string | undefined;
}

export interface RewardEvidenceQuery {
  readonly factoryId: string;
  readonly arm: { readonly id: string; readonly slug: string };
  readonly agent: string;
  readonly formula: RewardFormula;
  readonly learnFrom: ResolvedLearnFrom;
  readonly maxTraces: number;
  readonly sizeOf: (value: Schema.Json) => number;
}

export type RewardProposalEvidence =
  | { readonly kind: "not_enough_runs"; readonly measured: number; readonly required: number }
  | { readonly kind: "nothing_to_learn"; readonly cohortSize: number; readonly reason: string }
  | {
      readonly kind: "ready";
      readonly cohortSize: number;
      readonly traces: ReadonlyArray<EvidenceTrace>;
      readonly goodExamples: ReadonlyArray<GoodExample>;
      readonly newestLessonAt: string;
    };

export interface EvidenceQuery {
  readonly factoryId: string;
  readonly arm: { readonly id: string; readonly slug: string };
  /** Whose answers are shown. */
  readonly agent: string;
  readonly passMark: number;
  readonly maxTraces: number;
  /** How many characters a value takes where it is sent. */
  readonly sizeOf: (value: Schema.Json) => number;
}

/** Text cut so that it takes no more than about `most` characters where it is sent. */
const clip = (sizeOf: EvidenceQuery["sizeOf"], text: string, most = TEXT_CHARS): string => {
  const trimmed = text.trim();
  if (sizeOf(trimmed) <= most) return trimmed;
  let short = trimmed.slice(0, most);
  for (let size = sizeOf(short); size > most; size = sizeOf(short)) short = short.slice(0, Math.floor((short.length * most) / size));
  // Not half of a character that takes two.
  return `${short.replace(/[\uD800-\uDBFF]$/, "")} [...]`;
};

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

const RemarkRows = Schema.Array(Schema.Struct({ verdict: Schema.String, note: Schema.NullOr(Schema.String), tags_json: Schema.String, created_at: Schema.String }));

/** What people said about a run other than that it is good, a review's decisions included. */
const remarksOn = (db: ControlPlaneSqlite, runId: string) =>
  Schema.decodeUnknownSync(RemarkRows)(
    db.all(sql`SELECT verdict, note, tags_json, created_at FROM annotations WHERE run_id = ${runId} AND verdict <> 'good' ORDER BY created_at DESC, rowid DESC`),
  ).map(({ verdict, note, tags_json, created_at }) => ({
    verdict,
    at: created_at,
    text: [note?.trim() ?? "", ...Option.getOrElse(decodeStrings(tags_json), () => []).map((tag) => `#${tag}`)].filter(Boolean).join(" "),
  }));

const decodeVerdict = Schema.decodeUnknownOption(
  Schema.Struct({ note: Schema.String, criteria: Schema.optionalKey(Schema.Array(CriterionResultSchema)) }),
);

/** What a judge found: the criteria the work failed, or else its note. */
const findingsOf = ({ outcome }: RunEntry): ReadonlyArray<string> => {
  const verdict = outcome?.ok ? Option.getOrUndefined(decodeVerdict(outcome.value)) : undefined;
  if (!verdict) return [];
  const failed = (verdict.criteria ?? []).filter(({ passed }) => !passed).map(({ id, score, evidence }) => `${id} (${score}): ${evidence}`);
  return failed.length > 0 ? failed.slice(0, MAX_FINDINGS) : [verdict.note.trim()].filter(Boolean);
};

const decodeAnswer = Schema.decodeUnknownOption(Schema.Struct({ value: Schema.Json, thread: Schema.JsonObject }));

/** What an entry's agent answered, as text. */
const textOf = ({ outcome }: RunEntry): string => {
  if (!outcome?.ok) return "";
  const said = Option.match(decodeAnswer(outcome.value), { onNone: () => outcome.value, onSome: ({ value }) => value });
  return typeof said === "string" ? said : JSON.stringify(said);
};

const isVerdict = ({ kind, outcome, score }: RunEntry): boolean => kind === "eval" && outcome?.ok === true && score !== null;
const lastFinished = (entries: ReadonlyArray<RunEntry>): RunEntry | undefined => [...entries].sort((a, b) => (a.finishedSeq ?? 0) - (b.finishedSeq ?? 0)).at(-1);

/**
 * The agent's last answer, or of a run that was sent back the one a person sent back, and the last verdict
 * given since. An earlier verdict was about another draft.
 */
const workOf = (entries: ReadonlyArray<RunEntry>, agent: string, sentBack: boolean) => {
  const kept = entries.filter(({ status }) => status !== "forgotten");
  const forgotten = entries.filter(({ status }) => status === "forgotten");
  const answerIn = (among: ReadonlyArray<RunEntry>) =>
    lastFinished(among.filter(({ outcome, agents = [] }) => outcome?.ok === true && agents.some((choice) => choice.agent === agent)));
  const returned = sentBack ? answerIn(forgotten) : undefined;
  const answer = returned ?? answerIn(kept);
  const since = answer?.finishedSeq ?? 0;
  const verdict = lastFinished((returned ? forgotten : kept).filter((entry) => isVerdict(entry) && (entry.finishedSeq ?? 0) >= since));
  return { answer, verdict, returned: returned !== undefined, lastScore: lastFinished(kept.filter(isVerdict))?.score ?? null };
};

/**
 * The run as a lesson, or undefined when it is none. Only a judge or a person can say that the work was not
 * good enough. Why a run failed says nothing about that: a crash, a timeout and a check of the workflow's own
 * look alike here.
 */
const lessonOf = (db: ControlPlaneSqlite, run: FinishedRun, { agent, passMark, sizeOf }: EvidenceQuery) => {
  const remarks = remarksOn(db, run.id);
  const rejected = run.status === "rejected";
  const sentBack = !rejected && remarks.some(({ verdict }) => verdict === "rewind");
  const { answer, verdict, returned, lastScore } = workOf(listRunEntries(db, run.id), agent, sentBack);
  // A person who called it good overrules the judge, and so does a score a person gave it afterwards.
  const liked = run.human_verdict === "good";
  const corrected = !returned && run.score !== lastScore ? run.score : null;
  const score = corrected ?? verdict?.score ?? null;
  const problem = rejected
    ? "rejected by a reviewer"
    : sentBack
      ? "sent back by a reviewer"
      : liked
        ? undefined
        : run.human_verdict !== null
          ? "marked bad by a person"
          : score !== null && score < passMark
            ? "below the pass mark"
            : corrected === null && (verdict?.blockers ?? 0) > 0
              ? "stopped by a hard blocker"
              : undefined;
  if (problem === undefined) return undefined;
  const text = answer ? clip(sizeOf, textOf(answer), OUTPUT_CHARS) : "";
  const trace: EvidenceTrace = {
    runId: run.id,
    title: clip(sizeOf, run.title, TITLE_CHARS),
    problem,
    ...(score === null ? {} : { score }),
    findings: verdict ? findingsOf(verdict).map((finding) => clip(sizeOf, finding)) : [],
    notes: remarks.map((remark) => clip(sizeOf, remark.text)).filter(Boolean).slice(0, MAX_NOTES),
    ...(text ? { output: text } : {}),
  };
  // Its history is gone, and nobody said anything about it.
  if (!text && trace.findings.length === 0 && trace.notes.length === 0) return undefined;
  return { trace: fitted(sizeOf, trace), at: [run.ended_at ?? "", ...remarks.map(({ at }) => at)].reduce((a, b) => (a > b ? a : b)) };
};

/** A run that is too long loses first most of what the agent wrote, then what the judge found last, then the oldest notes. */
const fitted = (sizeOf: EvidenceQuery["sizeOf"], trace: EvidenceTrace): EvidenceTrace => {
  let short = trace;
  const tooLong = () => sizeOf(short) > RUN_CHARS;
  if (tooLong() && short.output !== undefined) short = { ...short, output: clip(sizeOf, short.output) };
  while (tooLong() && short.findings.length > 1) short = { ...short, findings: short.findings.slice(0, -1) };
  while (tooLong() && short.notes.length > 1) short = { ...short, notes: short.notes.slice(0, -1) };
  if (tooLong()) short = { ...short, problem: clip(sizeOf, short.problem, TEXT_CHARS) };
  return short;
};

const fittedExample = (sizeOf: EvidenceQuery["sizeOf"], example: GoodExample): GoodExample => {
  let short = example;
  if (sizeOf(short) > RUN_CHARS && short.output) short = { ...short, output: clip(sizeOf, short.output) };
  if (sizeOf(short) > RUN_CHARS && short.feedback !== undefined) short = { ...short, feedback: clip(sizeOf, short.feedback, TEXT_CHARS) };
  return short;
};

const formatMetricNumber = (value: number): string => String(Number(value.toFixed(4)));

const medianOf = (values: ReadonlyArray<number>): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const high = sorted[mid] ?? 0;
  if (sorted.length % 2 === 1) return high;
  return ((sorted[mid - 1] ?? 0) + high) / 2;
};

const metricLabels = (formula: RewardFormula): ReadonlyArray<string> => {
  const counts = new Map<string, number>();
  for (const { metric } of formula.metrics) counts.set(metric, (counts.get(metric) ?? 0) + 1);
  return formula.metrics.map(({ metric, afterHours }) =>
    (counts.get(metric) ?? 0) > 1 && afterHours ? `${metric} (${afterHours.from}-${afterHours.to}h)` : metric,
  );
};

interface MeasuredCohortEntry {
  readonly run: FinishedRun;
  readonly strict: StrictReward;
}

/**
 * Collect worst and best measured passed runs of one arm, ranked by strict reward.
 * Never mixes arms, never ranks unmeasured runs, and lets human verdicts overrule metrics.
 */
export const collectRewardProposalEvidence = (db: ControlPlaneSqlite, query: RewardEvidenceQuery): RewardProposalEvidence => {
  const { factoryId, arm, agent, formula, learnFrom, maxTraces, sizeOf } = query;
  const distinctMetrics = [...new Set(formula.metrics.map(({ metric }) => metric))];
  if (distinctMetrics.length === 0) {
    return { kind: "nothing_to_learn", cohortSize: 0, reason: `Factory "${factoryId}" has no metrics in its reward formula` };
  }

  const hasAllMetrics = sql.join(
    distinctMetrics.map((key) => sql`EXISTS (SELECT 1 FROM run_metrics m WHERE m.run_id = r.id AND m.metric_key = ${key})`),
    sql` AND `,
  );
  const scoreRequired = formula.scoreWeight > 0 ? sql` AND r.rubric_score IS NOT NULL` : sql``;

  const cohort: Array<MeasuredCohortEntry> = [];
  for (let offset = 0; cohort.length < RECENT_RUNS; offset += RECENT_RUNS) {
    const page = Schema.decodeUnknownSync(RunRows)(
      db.all(sql`SELECT id, title, status, rubric_score AS score, human_verdict,
          COALESCE(published_at, ${endedAt}, updated_at) AS ended_at
        FROM factory_runs r
        WHERE factory_id = ${factoryId} AND arm_id IN (${arm.id}, ${arm.slug}) AND status = 'passed'
          AND ${hasAllMetrics}${scoreRequired}
        ORDER BY COALESCE(published_at, updated_at) DESC, id DESC
        LIMIT ${RECENT_RUNS} OFFSET ${offset}`),
    );
    if (page.length === 0) break;
    const strictMap = strictRewardsForRuns(
      db,
      formula,
      page.map((run) => ({ runId: run.id, score: run.score, endedAt: run.ended_at ?? "" })),
    );
    for (const run of page) {
      const strict = strictMap.get(run.id);
      if (strict) {
        cohort.push({ run, strict });
        if (cohort.length >= RECENT_RUNS) break;
      }
    }
    if (page.length < RECENT_RUNS) break;
  }

  if (cohort.length < learnFrom.minRuns) {
    return { kind: "not_enough_runs", measured: cohort.length, required: learnFrom.minRuns };
  }

  const labels = metricLabels(formula);
  const medians = formula.metrics.map((_term, idx) => {
    const values: Array<number> = [];
    for (const entry of cohort) {
      const measured = entry.strict.metrics[idx];
      if (measured !== undefined) values.push(measured.measurement.value);
    }
    return medianOf(values);
  });

  const metricSummary = (entry: MeasuredCohortEntry): string =>
    entry.strict.metrics
      .map((measured, idx) => `${labels[idx] ?? measured.term.metric} ${formatMetricNumber(measured.measurement.value)} (median ${formatMetricNumber(medians[idx] ?? 0)})`)
      .join("; ");

  const ranked = [...cohort].sort((a, b) => a.strict.reward - b.strict.reward || (a.run.id < b.run.id ? -1 : a.run.id > b.run.id ? 1 : 0));
  const worstCount = Math.max(1, Math.floor(ranked.length * learnFrom.worst));
  const bestCount = Math.max(1, Math.floor(ranked.length * learnFrom.best));
  const worstSlice = ranked.slice(0, worstCount);
  const bestSlice = ranked.slice(ranked.length - bestCount).reverse();

  // A person overrules the metrics: marked good is never a lesson; marked bad is never a good example.
  const worstCandidates = worstSlice.filter(({ run }) => run.human_verdict !== "good");
  const bestCandidates = bestSlice.filter(({ run }) => run.human_verdict === null || run.human_verdict === "good");

  const builtTraces: Array<{ readonly trace: EvidenceTrace; readonly reward: number }> = [];
  for (const entry of worstCandidates) {
    if (builtTraces.length >= maxTraces) break;
    const { run } = entry;
    const remarks = remarksOn(db, run.id);
    const { answer, verdict, lastScore } = workOf(listRunEntries(db, run.id), agent, false);
    const text = answer ? clip(sizeOf, textOf(answer), OUTPUT_CHARS) : "";
    const findings = verdict ? findingsOf(verdict).map((finding) => clip(sizeOf, finding)) : [];
    const notes = remarks.map((remark) => clip(sizeOf, remark.text)).filter(Boolean).slice(0, MAX_NOTES);
    if (!text && findings.length === 0 && notes.length === 0) continue;
    const score = run.score ?? lastScore ?? verdict?.score ?? null;
    const problem = clip(sizeOf, `low measured reward (${formatMetricNumber(entry.strict.reward)}): ${metricSummary(entry)}`, FEEDBACK_CHARS);
    const trace = fitted(sizeOf, {
      runId: run.id,
      title: clip(sizeOf, run.title, TITLE_CHARS),
      problem,
      ...(score === null ? {} : { score }),
      findings,
      notes,
      ...(text ? { output: text } : {}),
    });
    builtTraces.push({ trace, reward: entry.strict.reward });
  }

  const builtGoods: Array<{ readonly example: GoodExample; readonly reward: number }> = [];
  for (const entry of bestCandidates) {
    if (builtGoods.length >= maxTraces) break;
    const { run } = entry;
    const { answer } = workOf(listRunEntries(db, run.id), agent, false);
    const output = answer ? clip(sizeOf, textOf(answer), OUTPUT_CHARS) : "";
    if (!output) continue;
    const feedback = clip(sizeOf, `high measured reward (${formatMetricNumber(entry.strict.reward)}): ${metricSummary(entry)}`, FEEDBACK_CHARS);
    const example = fittedExample(sizeOf, {
      runId: run.id,
      title: clip(sizeOf, run.title, TITLE_CHARS),
      output,
      feedback,
    });
    builtGoods.push({ example, reward: entry.strict.reward });
  }

  // Alternate adding worst and best runs so long texts never starve either group, staying within 30,000 chars.
  const traces: Array<EvidenceTrace> = [];
  const goodExamples: Array<GoodExample> = [];
  const traceRewards: Array<number> = [];
  const goodRewards: Array<number> = [];
  let traceIdx = 0;
  let goodIdx = 0;
  while (traceIdx < builtTraces.length || goodIdx < builtGoods.length) {
    let added = false;
    while (traceIdx < builtTraces.length) {
      const next = builtTraces[traceIdx];
      traceIdx += 1;
      if (next && sizeOf([...traces, next.trace]) + sizeOf(goodExamples) <= EVIDENCE_CHARS) {
        traces.push(next.trace);
        traceRewards.push(next.reward);
        added = true;
        break;
      }
    }
    while (goodIdx < builtGoods.length) {
      const next = builtGoods[goodIdx];
      goodIdx += 1;
      if (next && sizeOf(traces) + sizeOf([...goodExamples, next.example]) <= EVIDENCE_CHARS) {
        goodExamples.push(next.example);
        goodRewards.push(next.reward);
        added = true;
        break;
      }
    }
    if (!added) break;
  }

  if (traces.length === 0 || goodExamples.length === 0) {
    return {
      kind: "nothing_to_learn",
      cohortSize: cohort.length,
      reason: `There is nothing to learn from: arm "${arm.slug}" has no usable worst and best measured runs to compare`,
    };
  }

  const minTraceReward = Math.min(...traceRewards);
  const maxGoodReward = Math.max(...goodRewards);
  if (minTraceReward >= maxGoodReward) {
    return {
      kind: "nothing_to_learn",
      cohortSize: cohort.length,
      reason: `There is nothing to learn from: the worst and best measured runs of arm "${arm.slug}" do not differ in reward`,
    };
  }

  const winningMetricIds: Array<string> = [];
  for (const { strict } of cohort) {
    for (const { measurement } of strict.metrics) {
      if (measurement.id !== undefined) winningMetricIds.push(measurement.id);
    }
  }
  const recordedAt = latestRewardMetricRecordedAt(db, factoryId, {
    runIds: cohort.map(({ run }) => run.id),
    winningMetricIds,
    metricKeys: rewardMetricKeys(formula),
    includeScore: formula.scoreWeight > 0,
  });
  let newestLessonAt = "";
  for (const { run } of cohort) {
    const rec = recordedAt.get(run.id) ?? "";
    const ended = run.ended_at ?? "";
    const at = rec > ended ? rec : ended;
    if (at > newestLessonAt) newestLessonAt = at;
  }

  return { kind: "ready", cohortSize: cohort.length, traces, goodExamples, newestLessonAt };
};

/** The latest runs of the arm whose work was not good enough, and some that went well. */
export const collectProposalEvidence = (db: ControlPlaneSqlite, query: EvidenceQuery): ProposalEvidence => {
  const { factoryId, arm, agent, passMark, maxTraces, sizeOf } = query;
  const finished = (condition: ReturnType<typeof sql>, limit: number, offset = 0): ReadonlyArray<FinishedRun> =>
    Schema.decodeUnknownSync(RunRows)(
      db.all(sql`SELECT id, title, status, rubric_score AS score, human_verdict, ${endedAt} AS ended_at
        FROM factory_runs r
        WHERE factory_id = ${factoryId} AND arm_id IN (${arm.id}, ${arm.slug}) AND ${condition}
        ORDER BY updated_at DESC, id LIMIT ${limit} OFFSET ${offset}`),
    );
  const turnedDown = sql`(status = 'rejected' OR (status IN ('passed', 'failed')
    AND (rubric_score < ${passMark} OR blocker_count > 0 OR human_verdict <> 'good'
      OR EXISTS (SELECT 1 FROM annotations a WHERE a.run_id = r.id AND a.verdict = 'rewind'))))`;

  const traces: Array<EvidenceTrace> = [];
  let newestLessonAt: string | undefined;
  /** Whether there is room for more. */
  const add = (run: FinishedRun): boolean => {
    const lesson = lessonOf(db, run, query);
    if (!lesson) return true;
    if (sizeOf([...traces, lesson.trace]) > TRACES_CHARS) return false;
    traces.push(lesson.trace);
    if (newestLessonAt === undefined || lesson.at > newestLessonAt) newestLessonAt = lesson.at;
    return traces.length < maxTraces;
  };
  for (let read = 0; read < MOST_RUNS_READ; read += PAGE_RUNS) {
    const page = finished(turnedDown, PAGE_RUNS, read);
    if (!page.every(add) || page.length < PAGE_RUNS) break;
  }
  if (traces.length === 0) return { traces, goodExamples: [], newestLessonAt };

  const passed = finished(sql`status = 'passed'`, RECENT_RUNS).map((run) => ({ ...run, humanVerdict: run.human_verdict }));
  const goodExamples: Array<GoodExample> = [];
  for (const { id, title } of harvestGoldenFewShots(passed, { minScore: passMark, max: MAX_GOOD_EXAMPLES })) {
    const { answer } = workOf(listRunEntries(db, id), agent, false);
    const output = answer ? clip(sizeOf, textOf(answer), OUTPUT_CHARS) : "";
    const example = { runId: id, title: clip(sizeOf, title, TITLE_CHARS), output };
    if (output && sizeOf(traces) + sizeOf([...goodExamples, example]) <= EVIDENCE_CHARS) goodExamples.push(example);
  }
  return { traces, goodExamples, newestLessonAt };
};

const ObjectiveRows = Schema.Array(
  Schema.Struct({
    id: Schema.String,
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

export interface MeasuredArm extends ArmObjectives {
  readonly slug: string;
  readonly config_json: string;
}

/** The arms of a factory with what they achieved: the figures `computeParetoFrontier` compares. */
export const measureArms = (db: ControlPlaneSqlite, factoryId: string, passMark: number): ReadonlyArray<MeasuredArm> =>
  Schema.decodeUnknownSync(ObjectiveRows)(
    db.all(sql`WITH recent AS (
        SELECT id, arm_id, rubric_score, human_verdict,
          ROW_NUMBER() OVER (PARTITION BY arm_id ORDER BY created_at DESC, id DESC) AS place
        FROM factory_runs WHERE factory_id = ${factoryId} AND status IN ('passed', 'failed', 'rejected')
      )
      SELECT a.id, a.slug, a.status, a.config_json, a.trials, a.successes, a.reward_sum, a.total_cost_millicents,
        (SELECT AVG((r.rubric_score >= ${passMark}) = (r.human_verdict = 'good')) FROM recent r
          WHERE r.arm_id IN (a.id, a.slug) AND r.place <= ${RECENT_RUNS} AND r.rubric_score IS NOT NULL AND r.human_verdict IS NOT NULL) AS agreement,
        (SELECT AVG(spent) FROM (SELECT SUM(t.duration_ms) AS spent FROM recent r JOIN run_activities t ON t.run_id = r.id
          WHERE r.arm_id IN (a.id, a.slug) AND r.place <= ${RECENT_RUNS} AND t.activity_kind = ${ATTEMPT_ACTIVITY_KIND}
          GROUP BY r.id)) AS work_ms
      FROM bandit_arms a WHERE a.factory_id = ${factoryId} ORDER BY a.rowid`),
  ).map((row) => ({
    armId: row.id,
    slug: row.slug,
    status: row.status,
    config_json: row.config_json,
    trials: row.trials,
    quality0to1: row.trials > 0 ? row.reward_sum / row.trials : 0,
    humanAgreement0to1: row.agreement ?? 0,
    costMillicentsPerPass: row.successes > 0 ? row.total_cost_millicents / row.successes : Infinity,
    avgWorkMs: row.work_ms ?? Infinity,
  }));
