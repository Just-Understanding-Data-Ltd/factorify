/**
 * What one run shows whoever proposes better instructions: what the agent answered, what a judge found in that
 * and what people said of it, each cut to a size that leaves room for other runs.
 */
import { sql } from "drizzle-orm";
import { Option, Schema } from "effect";
import { lastVerdictOn } from "@domains/annotations";
import { listRunEntries } from "@domains/factory-runs";
import { type EvidenceTrace, type GoodExample, promptChars } from "@factorify/optimizer/proposal";
import { decodeStrings, type ControlPlaneSqlite } from "@factorify/runtime";
import { answerIn, CriterionResultSchema, type RunEntry } from "@factorify/sdk/protocol";

/** The most characters of one text and of one run, counted as they are sent. */
const TEXT_CHARS = 400;
const TITLE_CHARS = 200;
const MEASURED_CHARS = 1_000;
const OUTPUT_CHARS = 2_000;
const RUN_CHARS = 5_000;
const MAX_NOTES = 5;
const MAX_FINDINGS = 10;

/** Text cut so that it takes no more than about `most` characters where it is sent. */
const clip = (text: string, most = TEXT_CHARS): string => {
  const trimmed = text.trim();
  if (promptChars(trimmed) <= most) return trimmed;
  let short = trimmed.slice(0, most);
  for (let size = promptChars(short); size > most; size = promptChars(short)) short = short.slice(0, Math.floor((short.length * most) / size));
  // Not half of a character that takes two.
  return `${short.replace(/[\uD800-\uDBFF]$/, "")} [...]`;
};

const RemarkRows = Schema.Array(Schema.Struct({ verdict: Schema.String, note: Schema.NullOr(Schema.String), tags_json: Schema.String, created_at: Schema.String }));

/** What people said about a run other than that it is good or better than another, a review's decisions included. */
export const remarksOn = (db: ControlPlaneSqlite, runId: string) =>
  Schema.decodeUnknownSync(RemarkRows)(
    db.all(sql`SELECT verdict, note, tags_json, created_at FROM annotations WHERE run_id = ${runId} AND verdict NOT IN ('good', 'better') ORDER BY created_at DESC, rowid DESC`),
  ).map(({ verdict, note, tags_json, created_at }) => ({
    verdict,
    at: created_at,
    text: [note?.trim() ?? "", ...Option.getOrElse(decodeStrings(tags_json), () => []).map((tag) => `#${tag}`)].filter(Boolean).join(" "),
  }));

/**
 * Whether a person called the run good in the face of what came to light at this time, or once it was over when no
 * time is given. Whoever approves a review knows what there is by then; a verdict on a run that is over stands.
 */
export const calledGood = (db: ControlPlaneSqlite, runId: string, cameToLight?: string): boolean => {
  const last = lastVerdictOn(db, runId);
  return last?.verdict === "good" && (last.review === null || (cameToLight !== undefined && last.at >= cameToLight));
};

/** What a step of a run ended with. */
type Ended = Pick<RunEntry, "outcome">;

const decodeVerdict = Schema.decodeUnknownOption(
  Schema.Struct({ note: Schema.String, criteria: Schema.optionalKey(Schema.Array(CriterionResultSchema)) }),
);

/** What a judge found: the criteria the work failed, or else its note. */
const findingsOf = ({ outcome }: Ended): ReadonlyArray<string> => {
  const verdict = outcome?.ok ? Option.getOrUndefined(decodeVerdict(outcome.value)) : undefined;
  if (!verdict) return [];
  const failed = (verdict.criteria ?? []).filter(({ passed }) => !passed).map(({ id, score, evidence }) => `${id} (${score}): ${evidence}`);
  return failed.length > 0 ? failed.slice(0, MAX_FINDINGS) : [verdict.note.trim()].filter(Boolean);
};

/** What an entry's agent answered, as text. */
const textOf = ({ outcome }: Ended): string => {
  if (!outcome?.ok) return "";
  const said = answerIn(outcome.value);
  return typeof said === "string" ? said : JSON.stringify(said);
};

const isVerdict = ({ kind, outcome, score }: RunEntry): boolean => kind === "eval" && outcome?.ok === true && score !== null;
const lastFinished = (entries: ReadonlyArray<RunEntry>): RunEntry | undefined => [...entries].sort((a, b) => (a.finishedSeq ?? 0) - (b.finishedSeq ?? 0)).at(-1);

/**
 * The agent's last answer, or of a run that was sent back the one a person sent back, and the last verdict
 * given since. An earlier verdict was about another draft.
 */
export const workOf = (db: ControlPlaneSqlite, runId: string, agent: string, sentBack = false) => {
  const entries = listRunEntries(db, runId);
  const kept = entries.filter(({ status }) => status !== "forgotten");
  const forgotten = entries.filter(({ status }) => status === "forgotten");
  const answerAmong = (among: ReadonlyArray<RunEntry>) =>
    lastFinished(among.filter(({ outcome, agents = [] }) => outcome?.ok === true && agents.some((choice) => choice.agent === agent)));
  const returned = sentBack ? answerAmong(forgotten) : undefined;
  const answer = returned ?? answerAmong(kept);
  const since = answer?.finishedSeq ?? 0;
  const verdict = lastFinished((returned ? forgotten : kept).filter((entry) => isVerdict(entry) && (entry.finishedSeq ?? 0) >= since));
  return { answer, verdict, returned: returned !== undefined, lastScore: lastFinished(kept.filter(isVerdict))?.score ?? null };
};

/** What the last judge of a run found, in few words: the criteria that the work failed, or else the judge's note. */
export const lastFindings = (db: ControlPlaneSqlite, runId: string): string | undefined => {
  const verdict = lastFinished(listRunEntries(db, runId).filter((entry) => entry.status !== "forgotten" && isVerdict(entry)));
  const said = verdict ? clip(findingsOf(verdict).join("\n")) : "";
  return said === "" ? undefined : said;
};

interface NamedRun {
  readonly id: string;
  readonly title: string;
}

interface Lesson {
  readonly problem: string;
  readonly score: number | null;
  readonly answer: Ended | undefined;
  readonly verdict: Ended | undefined;
  readonly remarks: ReturnType<typeof remarksOn>;
}

/** A run to learn from, or undefined when its history is gone and nobody said anything about it. */
export const traceOf = ({ id, title }: NamedRun, { problem, score, answer, verdict, remarks }: Lesson): EvidenceTrace | undefined => {
  const output = answer ? clip(textOf(answer), OUTPUT_CHARS) : "";
  const findings = verdict ? findingsOf(verdict).map((finding) => clip(finding)) : [];
  const notes = remarks.map(({ text }) => clip(text)).filter(Boolean).slice(0, MAX_NOTES);
  if (!output && findings.length === 0 && notes.length === 0) return undefined;
  let trace: EvidenceTrace = {
    runId: id,
    title: clip(title, TITLE_CHARS),
    problem: clip(problem, MEASURED_CHARS),
    ...(score === null ? {} : { score }),
    findings,
    notes,
    ...(output ? { output } : {}),
  };
  // One that is too long loses most of what the agent wrote, and then what the judge found last. There is room for all else.
  const tooLong = () => promptChars(trace) > RUN_CHARS;
  if (tooLong() && output) trace = { ...trace, output: clip(output) };
  while (tooLong() && trace.findings.length > 1) trace = { ...trace, findings: trace.findings.slice(0, -1) };
  return trace;
};

/** A run whose work is to be kept up, with what was measured of it if anything was, or undefined when its answer is gone. */
export const exampleOf = ({ id, title }: NamedRun, { answer }: Pick<Lesson, "answer">, measured?: string): GoodExample | undefined => {
  const output = answer ? clip(textOf(answer), OUTPUT_CHARS) : "";
  return output ? { runId: id, title: clip(title, TITLE_CHARS), output, ...(measured === undefined ? {} : { feedback: clip(measured, MEASURED_CHARS) }) } : undefined;
};
