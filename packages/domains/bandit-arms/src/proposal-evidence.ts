/**
 * What a proposal learns from: the finished runs of one arm, read from the runs, their journals and what
 * people said about them. The control-plane tables read here have no Drizzle definition yet, so rows come
 * through parameterised Drizzle `sql` and are decoded with a schema.
 */
import { sql } from "drizzle-orm";
import { Option, Schema } from "effect";
import { ATTEMPT_ACTIVITY_KIND, listRunEntries } from "@tx-agent-kit/factory-runs";
import type { ControlPlaneSqlite } from "@tx-agent-kit/runtime";
import { CriterionResultSchema, type RunEntry } from "@tx-agent-kit/sdk/protocol";
import { type ArmObjectives, harvestGoldenFewShots } from "./gepa";

/** The most characters of one text, of one run, and of everything that went wrong together. */
const TEXT_CHARS = 400;
const OUTPUT_CHARS = 2_000;
const RUN_CHARS = 5_000;
const ALL_RUNS_CHARS = 30_000;
const MAX_NOTES = 5;
const MAX_FINDINGS = 10;
const MAX_GOOD_EXAMPLES = 3;
/** How many of the latest runs an arm's figures and good examples are taken from. */
const RECENT_RUNS = 100;

export interface EvidenceTrace {
  readonly runId: string;
  readonly title: string;
  readonly problem: string;
  readonly score?: number;
  readonly findings: ReadonlyArray<string>;
  readonly notes: ReadonlyArray<string>;
  readonly error?: string;
  readonly output?: string;
}
export interface ProposalEvidence {
  readonly traces: ReadonlyArray<EvidenceTrace>;
  readonly goodExamples: ReadonlyArray<{ readonly runId: string; readonly title: string; readonly output: string }>;
}

const clip = (text: string, most = TEXT_CHARS): string => {
  const trimmed = text.trim();
  return trimmed.length <= most ? trimmed : `${trimmed.slice(0, most)} [...]`;
};

const RunRows = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    title: Schema.String,
    status: Schema.String,
    score: Schema.NullOr(Schema.Number),
    human_verdict: Schema.NullOr(Schema.String),
    arm_reward: Schema.NullOr(Schema.Number),
    last_error: Schema.NullOr(Schema.String),
    /** Of the event that failed it. */
    failure_json: Schema.NullOr(Schema.String),
  }),
);
type FinishedRun = (typeof RunRows.Type)[number];

const RemarkRows = Schema.Array(Schema.Struct({ verdict: Schema.String, note: Schema.NullOr(Schema.String), tags_json: Schema.String }));
const decodeTags = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)));

/** What people said about a run other than that it is good, a review's decisions included. */
const remarksOn = (db: ControlPlaneSqlite, runId: string) =>
  Schema.decodeUnknownSync(RemarkRows)(
    db.all(sql`SELECT verdict, note, tags_json FROM annotations WHERE run_id = ${runId} AND verdict <> 'good' ORDER BY created_at DESC, rowid DESC`),
  ).map(({ verdict, note, tags_json }) => ({
    verdict,
    text: [note?.trim() ?? "", ...Option.getOrElse(decodeTags(tags_json), () => []).map((tag) => `#${tag}`)].filter(Boolean).join(" "),
  }));

const decodeFailure = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ errorSignature: Schema.NullOr(Schema.String), retryable: Schema.optional(Schema.Boolean) })),
);

/** Failures of the machine, the provider or the workflow's code. No instructions would have prevented them. */
const OUTSIDE_THE_WORK =
  /^(agent_|provider_|command_|artifact_|unknown_agent_|value_|child_|r2_|arm_malformed$|defect$|interrupted$|invalid_run_id$|journal_unavailable$|name_too_long$|no_folder$|output_too_long$|reference_unreadable$|workflow_mistake$)/;

/** Whether a failed run failed at its work: not for want of retries, a crash, or a limit on spend. */
const failedAtItsWork = (run: FinishedRun): boolean => {
  // Only a failure of the work itself counted against the arm.
  if (run.status !== "failed" || run.arm_reward !== 0) return false;
  const { errorSignature: signature, retryable = false } = Option.getOrElse(decodeFailure(run.failure_json), () => ({ errorSignature: null, retryable: false }));
  if (signature === "answer_does_not_fit") return true;
  return signature !== null && !retryable && !OUTSIDE_THE_WORK.test(signature);
};

const decodeVerdict = Schema.decodeUnknownOption(
  Schema.Struct({ note: Schema.String, passed: Schema.Boolean, criteria: Schema.optionalKey(Schema.Array(CriterionResultSchema)) }),
);

/** What the last judge that turned the work down found: the criteria it failed, or else its note. */
const findingsOf = (entries: ReadonlyArray<RunEntry>): ReadonlyArray<string> => {
  const verdicts = entries.flatMap(({ kind, outcome }) => (kind === "eval" && outcome?.ok ? Option.toArray(decodeVerdict(outcome.value)) : []));
  const verdict = verdicts.filter(({ passed }) => !passed).at(-1) ?? verdicts.at(-1);
  if (!verdict) return [];
  const failed = (verdict.criteria ?? []).filter(({ passed }) => !passed).map(({ id, score, evidence }) => `${id} (${score}): ${clip(evidence)}`);
  return failed.length > 0 ? failed.slice(0, MAX_FINDINGS) : [clip(verdict.note)].filter(Boolean);
};

const decodeAnswer = Schema.decodeUnknownOption(Schema.Struct({ value: Schema.Json, thread: Schema.JsonObject }));

/** What the agent answered last, or, of a run that was sent back, the version a person sent back. */
const outputOf = (entries: ReadonlyArray<RunEntry>, agent: string, sentBack: boolean): string | undefined => {
  const answered = entries.filter(({ outcome, agents }) => outcome?.ok === true && (agents ?? []).some((choice) => choice.agent === agent));
  const entry = (sentBack ? answered.filter(({ status }) => status === "forgotten").at(-1) : undefined) ?? answered.at(-1);
  if (!entry?.outcome?.ok) return undefined;
  const { value } = entry.outcome;
  const said = Option.match(decodeAnswer(value), { onNone: () => value, onSome: (answer) => answer.value });
  return clip(typeof said === "string" ? said : JSON.stringify(said), OUTPUT_CHARS) || undefined;
};

/** The run as a lesson, or undefined when nothing in it is one. */
const traceOf = (db: ControlPlaneSqlite, run: FinishedRun, { agent, passMark }: Pick<EvidenceQuery, "agent" | "passMark">): EvidenceTrace | undefined => {
  const remarks = remarksOn(db, run.id);
  const sentBack = run.status === "rejected" || remarks.some(({ verdict }) => verdict === "rewind");
  // A person who called it good overrules the judge.
  const liked = run.human_verdict === "good";
  const disliked = run.human_verdict !== null && !liked;
  const below = run.score !== null && run.score < passMark && !liked;
  const failed = failedAtItsWork(run) && !liked;
  const problem = sentBack ? "sent back by a reviewer" : disliked ? "marked bad by a person" : below ? "below the pass mark" : failed ? "failed" : undefined;
  if (problem === undefined) return undefined;
  const entries = listRunEntries(db, run.id);
  const output = outputOf(entries, agent, sentBack);
  return {
    runId: run.id,
    title: clip(run.title, 200),
    problem,
    ...(run.score === null ? {} : { score: run.score }),
    findings: findingsOf(entries),
    notes: remarks.map(({ text }) => clip(text)).filter(Boolean).slice(0, MAX_NOTES),
    ...(failed && run.last_error ? { error: clip(run.last_error) } : {}),
    ...(output === undefined ? {} : { output }),
  };
};

const sizeOf = (trace: EvidenceTrace): number => JSON.stringify(trace).length;

/** A run that is too long loses first what the agent wrote, then what the judge found last. */
const fitted = (trace: EvidenceTrace): EvidenceTrace => {
  let short = trace;
  if (sizeOf(short) > RUN_CHARS) {
    const { output, ...rest } = short;
    short = output === undefined ? rest : { ...rest, output: clip(output, TEXT_CHARS) };
  }
  while (sizeOf(short) > RUN_CHARS && short.findings.length > 1) short = { ...short, findings: short.findings.slice(0, -1) };
  return short;
};

export interface EvidenceQuery {
  readonly factoryId: string;
  readonly arm: { readonly id: string; readonly slug: string };
  /** Whose answers are shown. */
  readonly agent: string;
  readonly passMark: number;
  readonly maxTraces: number;
}

/** The latest runs of the arm that went wrong for a reason instructions can address, and some that went well. */
export const collectProposalEvidence = (db: ControlPlaneSqlite, query: EvidenceQuery): ProposalEvidence => {
  const { factoryId, arm, agent, passMark, maxTraces } = query;
  const finished = (condition: ReturnType<typeof sql>, limit: number): ReadonlyArray<FinishedRun> =>
    Schema.decodeUnknownSync(RunRows)(
      db.all(sql`SELECT id, title, status, rubric_score AS score, human_verdict, arm_reward, last_error,
          (SELECT payload_json FROM factory_events e WHERE e.run_id = r.id AND e.event_type = 'run_failed'
             ORDER BY e.occurred_at DESC LIMIT 1) AS failure_json
        FROM factory_runs r
        WHERE factory_id = ${factoryId} AND arm_id IN (${arm.id}, ${arm.slug}) AND ${condition}
        ORDER BY updated_at DESC, id LIMIT ${limit}`),
    );

  const traces: Array<EvidenceTrace> = [];
  let room = ALL_RUNS_CHARS;
  const wentWrong = sql`(status = 'rejected' OR (status = 'failed' AND arm_reward = 0) OR (status IN ('passed', 'failed')
    AND (rubric_score < ${passMark} OR human_verdict <> 'good' OR EXISTS (SELECT 1 FROM annotations a WHERE a.run_id = r.id AND a.verdict = 'rewind'))))`;
  // Some of these turn out to say nothing about the work, so more are read than are used.
  for (const run of finished(wentWrong, maxTraces * 5)) {
    if (traces.length >= maxTraces) break;
    const found = traceOf(db, run, query);
    if (!found) continue;
    const trace = fitted(found);
    room -= sizeOf(trace);
    if (room < 0) break;
    traces.push(trace);
  }
  if (traces.length === 0) return { traces, goodExamples: [] };

  const passed = finished(sql`status = 'passed'`, RECENT_RUNS).map((run) => ({ ...run, humanVerdict: run.human_verdict }));
  const goodExamples = harvestGoldenFewShots(passed, { minScore: passMark, max: MAX_GOOD_EXAMPLES }).flatMap(({ id, title }) => {
    const output = outputOf(listRunEntries(db, id), agent, false);
    return output === undefined ? [] : [{ runId: id, title: clip(title, 200), output }];
  });
  return { traces, goodExamples };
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
